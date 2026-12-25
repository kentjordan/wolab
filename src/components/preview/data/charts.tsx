// Lightweight SVG charts for the profile and column views: histogram,
// sparklines, frequency bars and a time series. Single-series charts in the
// accent hue; outliers use the warning tone and are labeled in a legend.
import { useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type RefObject } from "react";
import type { HistogramBin } from "../../../lib/dataApi";
import { fmtCompact, fmtInt, fmtNum, fmtPct, fmtTime, parseIsoUTC, type Period } from "./format";

export function useWidth<T extends HTMLElement>(): [RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width];
}

export function niceTicks(min: number, max: number, count = 5): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [];
  if (min === max) return [min];
  const span = max - min;
  const step0 = span / Math.max(1, count);
  const mag = 10 ** Math.floor(Math.log10(step0));
  const norm = step0 / mag;
  const step = (norm >= 7.5 ? 10 : norm >= 3.5 ? 5 : norm >= 1.5 ? 2 : 1) * mag;
  const ticks: number[] = [];
  const start = Math.ceil(min / step - 1e-9) * step;
  for (let v = start; v <= max + step * 1e-9; v += step) ticks.push(Math.abs(v) < step * 1e-9 ? 0 : parseFloat(v.toPrecision(12)));
  return ticks;
}

function barPath(x: number, y: number, w: number, h: number, r: number): string {
  const rr = Math.max(0, Math.min(r, w / 2, h));
  return `M${x},${y + h}V${y + rr}Q${x},${y} ${x + rr},${y}H${x + w - rr}Q${x + w},${y} ${x + w},${y + rr}V${y + h}Z`;
}

// ---------------------------------------------------------------------------
// Histogram with axes, hover tooltips and optional outlier fences
// ---------------------------------------------------------------------------

export function Histogram({ bins, height = 220, bounds, total }: { bins: HistogramBin[]; height?: number; bounds?: [number, number]; total?: number }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  if (!bins.length) return <div className="ci-note">No values to plot.</div>;
  const m = { top: 12, right: 14, bottom: 26, left: 46 };
  const iw = Math.max(20, width - m.left - m.right);
  const ih = height - m.top - m.bottom;
  const maxC = Math.max(1, ...bins.map((b) => b.count));
  const yTicks = niceTicks(0, maxC, 4);
  const yMax = Math.max(maxC, yTicks[yTicks.length - 1] ?? maxC);
  const x0 = bins[0].start;
  const x1 = bins[bins.length - 1].end;
  const single = x1 === x0;
  const sx = (v: number) => m.left + (single ? iw / 2 : ((v - x0) / (x1 - x0)) * iw);
  const sy = (c: number) => m.top + ih - (c / yMax) * ih;
  const xTicks = single ? [x0] : niceTicks(x0, x1, Math.max(2, Math.floor(iw / 90)));
  const sum = total ?? bins.reduce((n, b) => n + b.count, 0);
  const isOut = (b: HistogramBin) => !!bounds && (b.end <= bounds[0] || b.start >= bounds[1]);
  const anyOut = bins.some((b) => b.count > 0 && isOut(b));

  const bars = bins.map((b, i) => {
    const left = single ? m.left + iw * 0.35 : sx(b.start);
    const right = single ? m.left + iw * 0.65 : sx(b.end);
    const slot = right - left;
    const gap = slot > 8 ? 2 : slot > 3 ? 1 : 0;
    const w = Math.max(1, slot - gap);
    const h = b.count > 0 ? Math.max(1.5, ih - (sy(b.count) - m.top)) : 0;
    return { b, i, left, slot, x: left + gap / 2, w, h };
  });

  const hb = hover != null ? bars[hover] : null;
  return (
    <div className="ch-wrap" ref={ref} onMouseLeave={() => setHover(null)}>
      {width > 0 && (
        <svg width={width} height={height} role="img" aria-label="Histogram">
          <g className="ch-axis">
            {yTicks.map((t) => (
              <g key={t}>
                <line className="ch-grid" x1={m.left} x2={m.left + iw} y1={sy(t)} y2={sy(t)} />
                <text x={m.left - 6} y={sy(t)} dy="0.32em" textAnchor="end">
                  {fmtCompact(t)}
                </text>
              </g>
            ))}
            {xTicks.map((t) => (
              <text key={t} x={sx(t)} y={m.top + ih + 16} textAnchor="middle">
                {fmtCompact(t)}
              </text>
            ))}
          </g>
          {bars.map(({ b, i, x, w, h }) =>
            h > 0 ? <path key={i} className={`ch-bar${isOut(b) ? " out" : ""}${hover === i ? " hover" : ""}`} d={barPath(x, m.top + ih - h, w, h, 3)} /> : null,
          )}
          <line className="ch-base" x1={m.left} x2={m.left + iw} y1={m.top + ih} y2={m.top + ih} />
          {bounds &&
            !single &&
            bounds.map((v, k) =>
              v > x0 && v < x1 ? (
                <g key={k}>
                  <line className="ch-fence" x1={sx(v)} x2={sx(v)} y1={m.top} y2={m.top + ih} />
                  <text className="ch-fence-label" x={sx(v) + (k === 0 ? -4 : 4)} y={m.top + 8} textAnchor={k === 0 ? "end" : "start"}>
                    {k === 0 ? "lower fence" : "upper fence"}
                  </text>
                </g>
              ) : null,
            )}
          {bars.map(({ i, left, slot }) => (
            <rect key={i} className="ch-hit" x={left} y={m.top} width={Math.max(1, slot)} height={ih} onMouseEnter={() => setHover(i)} />
          ))}
        </svg>
      )}
      {hb && (
        <div className="ch-tip" style={{ left: hb.x + hb.w / 2, top: m.top + ih - hb.h }}>
          <div>
            {single ? fmtNum(hb.b.start) : `${fmtNum(hb.b.start)} – ${fmtNum(hb.b.end)}`}
          </div>
          <div>
            <b>{fmtInt(hb.b.count)}</b> <span className="muted">rows · {fmtPct(sum ? (hb.b.count / sum) * 100 : 0)}</span>
          </div>
        </div>
      )}
      {anyOut && (
        <div className="ch-legend">
          <span>
            <span className="ch-swatch" style={{ background: "var(--accent)" }} />
            within IQR fences
          </span>
          <span>
            <span className="ch-swatch" style={{ background: "var(--warning)" }} />
            outliers (outside 1.5 × IQR)
          </span>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Sparklines for the profile table
// ---------------------------------------------------------------------------

export function MiniHistogram({ bins, width = 110, height = 26, bounds }: { bins: HistogramBin[]; width?: number; height?: number; bounds?: [number, number] }) {
  if (!bins.length) return null;
  const max = Math.max(1, ...bins.map((b) => b.count));
  const slot = width / bins.length;
  const gap = slot > 4 ? 1 : 0;
  const title = `${fmtNum(bins[0].start)} – ${fmtNum(bins[bins.length - 1].end)}`;
  return (
    <svg className="ch-mini" width={width} height={height} role="img" aria-label={`Distribution ${title}`}>
      <title>{title}</title>
      {bins.map((b, i) => {
        const h = b.count > 0 ? Math.max(1, (b.count / max) * (height - 1)) : 0;
        const out = !!bounds && (b.end <= bounds[0] || b.start >= bounds[1]);
        return h > 0 ? <rect key={i} className={out ? "out" : undefined} x={i * slot + gap / 2} y={height - h} width={Math.max(0.8, slot - gap)} height={h} rx={Math.min(1.5, slot / 3)} /> : null;
      })}
      <rect className="bg" x={0} y={height - 1} width={width} height={1} />
    </svg>
  );
}

/** Horizontal share bar of the most frequent values (and the remainder). */
export function MiniFreqBar({ top, total, width = 110, height = 10 }: { top: { value: string; count: number }[]; total: number; width?: number; height?: number }) {
  if (!top.length || total <= 0) return null;
  let x = 0;
  const shades = [1, 0.72, 0.52, 0.38, 0.28];
  const segs = top.slice(0, 5).map((t, i) => {
    const w = Math.max(1, (t.count / total) * width);
    const seg = { x, w: Math.max(0.5, w - 1.5), o: shades[i], label: `${t.value}: ${fmtInt(t.count)} (${fmtPct((t.count / total) * 100)})` };
    x += w;
    return seg;
  });
  const title = segs.map((s) => s.label).join("\n");
  return (
    <svg className="ch-mini" width={width} height={height + 8} role="img" aria-label="Top values share">
      <title>{title}</title>
      <rect className="bg" x={0} y={4} width={width} height={height} rx={2} />
      {segs.map((s, i) => (
        <rect key={i} x={s.x} y={4} width={Math.min(s.w, Math.max(0, width - s.x))} height={height} rx={2} style={{ opacity: s.o }} />
      ))}
    </svg>
  );
}

// ---------------------------------------------------------------------------
// Frequency bars (categorical columns)
// ---------------------------------------------------------------------------

export function FrequencyBars({ items, total }: { items: { value: string | null; count: number }[]; total: number }) {
  const max = Math.max(1, ...items.map((i) => i.count));
  return (
    <div className="ch-freq" role="list">
      {items.map((it, k) => (
        <div key={k} className="ch-freq-row" role="listitem" title={`${it.value ?? "null"}: ${fmtInt(it.count)}`}>
          <span className="ch-freq-label">{it.value == null ? <span className="dg-null">null</span> : it.value === "" ? <span className="dg-null">empty</span> : it.value}</span>
          <span className="ch-freq-track">
            <span className="ch-freq-fill" style={{ width: `${(it.count / max) * 100}%` }} />
          </span>
          <span className="ch-freq-count">{fmtInt(it.count)}</span>
          <span className="ch-freq-pct">{fmtPct(total ? (it.count / total) * 100 : 0)}</span>
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Time series (datetime columns): area + line, empty periods filled with 0
// ---------------------------------------------------------------------------

function stepPeriod(t: number, period: Period): number {
  if (period === "month") {
    const d = new Date(t);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1, d.getUTCHours(), d.getUTCMinutes());
  }
  return t + (period === "hour" ? 3600000 : period === "day" ? 86400000 : 7 * 86400000);
}

export function fillPeriods(series: { t: string; count: number }[], period: Period): { t: number; count: number }[] {
  const pts = series.map((s) => ({ t: parseIsoUTC(s.t), count: s.count })).filter((p) => Number.isFinite(p.t));
  if (pts.length < 2) return pts;
  const out: { t: number; count: number }[] = [];
  let j = 0;
  const end = pts[pts.length - 1].t;
  let guard = 0;
  for (let t = pts[0].t; t <= end && guard < 20000; t = stepPeriod(t, period), guard++) {
    // Align with the actual period starts reported by the service.
    while (j < pts.length && pts[j].t < t) out.push(pts[j++]);
    if (j < pts.length && pts[j].t === t) out.push(pts[j++]);
    else out.push({ t, count: 0 });
  }
  while (j < pts.length) out.push(pts[j++]);
  return guard >= 20000 ? pts : out;
}

export function TimeSeriesChart({ series, period, height = 220 }: { series: { t: string; count: number }[]; period: Period; height?: number }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const pts = useMemo(() => fillPeriods(series, period), [series, period]);
  if (!pts.length) return <div className="ci-note">No values to plot.</div>;
  const m = { top: 12, right: 16, bottom: 26, left: 46 };
  const iw = Math.max(20, width - m.left - m.right);
  const ih = height - m.top - m.bottom;
  const t0 = pts[0].t;
  const t1 = pts[pts.length - 1].t;
  const maxC = Math.max(1, ...pts.map((p) => p.count));
  const yTicks = niceTicks(0, maxC, 4);
  const yMax = Math.max(maxC, yTicks[yTicks.length - 1] ?? maxC);
  const sx = (t: number) => m.left + (t1 === t0 ? iw / 2 : ((t - t0) / (t1 - t0)) * iw);
  const sy = (c: number) => m.top + ih - (c / yMax) * ih;
  const line = pts.map((p, i) => `${i ? "L" : "M"}${sx(p.t).toFixed(1)},${sy(p.count).toFixed(1)}`).join("");
  const area = `${line}L${sx(t1).toFixed(1)},${m.top + ih}L${sx(t0).toFixed(1)},${m.top + ih}Z`;
  const nTicks = Math.max(2, Math.min(pts.length, Math.floor(iw / 110)));
  const tickIdx = Array.from(new Set(Array.from({ length: nTicks }, (_, k) => Math.round((k * (pts.length - 1)) / Math.max(1, nTicks - 1)))));
  const sameYear = new Date(t0).getUTCFullYear() === new Date(t1).getUTCFullYear();

  const onMove = (e: ReactMouseEvent<SVGRectElement>) => {
    const rect = (e.currentTarget as SVGRectElement).getBoundingClientRect();
    const x = e.clientX - rect.left;
    const t = t0 + (x / Math.max(1, rect.width)) * (t1 - t0);
    let lo = 0;
    let hi = pts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pts[mid].t < t) lo = mid + 1;
      else hi = mid;
    }
    const i = lo > 0 && Math.abs(pts[lo - 1].t - t) < Math.abs(pts[lo].t - t) ? lo - 1 : lo;
    setHover(i);
  };

  const hp = hover != null ? pts[hover] : null;
  return (
    <div className="ch-wrap" ref={ref} onMouseLeave={() => setHover(null)}>
      {width > 0 && (
        <svg width={width} height={height} role="img" aria-label="Rows per period over time">
          <g className="ch-axis">
            {yTicks.map((t) => (
              <g key={t}>
                <line className="ch-grid" x1={m.left} x2={m.left + iw} y1={sy(t)} y2={sy(t)} />
                <text x={m.left - 6} y={sy(t)} dy="0.32em" textAnchor="end">
                  {fmtCompact(t)}
                </text>
              </g>
            ))}
            {tickIdx.map((i, k) => (
              <text key={i} x={sx(pts[i].t)} y={m.top + ih + 16} textAnchor={k === 0 ? "start" : k === tickIdx.length - 1 ? "end" : "middle"}>
                {fmtTime(pts[i].t, period === "hour" ? "hour" : period === "month" ? "month" : "day", !sameYear || period === "month")}
              </text>
            ))}
          </g>
          {pts.length > 1 ? (
            <>
              <path className="ch-area" d={area} />
              <path className="ch-line" d={line} />
            </>
          ) : (
            <circle className="ch-dot" cx={sx(pts[0].t)} cy={sy(pts[0].count)} r={4} />
          )}
          <line className="ch-base" x1={m.left} x2={m.left + iw} y1={m.top + ih} y2={m.top + ih} />
          {hp && (
            <>
              <line className="ch-cross" x1={sx(hp.t)} x2={sx(hp.t)} y1={m.top} y2={m.top + ih} />
              <circle className="ch-dot" cx={sx(hp.t)} cy={sy(hp.count)} r={4} />
            </>
          )}
          <rect className="ch-hit" x={m.left} y={m.top} width={iw} height={ih} onMouseMove={onMove} />
        </svg>
      )}
      {hp && (
        <div className="ch-tip" style={{ left: sx(hp.t), top: sy(hp.count) }}>
          <div>{fmtTime(hp.t, period === "week" ? "day" : period)}{period === "week" ? " (week)" : ""}</div>
          <div>
            <b>{fmtInt(hp.count)}</b> <span className="muted">rows</span>
          </div>
        </div>
      )}
    </div>
  );
}
