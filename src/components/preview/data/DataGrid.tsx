// Virtualized, server-paged data grid shared by every data viewer.
//
// Rows are fetched in pages of PAGE rows as the user scrolls (one request in
// flight at a time, always for the rows currently on screen), cached, and
// evicted so at most MAX_PAGES pages live in memory. Sorting, filtering and
// search are pushed down to `fetchPage` (DuckDB for files, an in-memory index
// for query results). Very tall tables are rendered with a scaled scrollbar so
// millions of rows stay within the browser's maximum element height.
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { ArrowDown, ArrowUp, Funnel, FunnelX, ScanSearch, Search, X } from "lucide-react";
import type { Cell, ColumnInfo, ColumnKind, Filter, FilterOp, RowsPage, SortSpec } from "../../../lib/dataApi";
import { errorMessage } from "../../../lib/ipc";
import { markServiceAnswered, Spinner, TypeBadge } from "./common";
import { cellText, copyText, fmtInt } from "./format";
import "./data.css";

export const ROW_H = 24;
const HEADER_H = 42;
const PAGE = 500;
const MAX_PAGES = 8;
const MAX_PHYS = 8_000_000;
const OVERSCAN = 8;
const PREFETCH = 150;
const COPY_LIMIT = 10_000;
const MIN_COL_W = 48;
const SCROLL_FETCH_DELAY = 60;

export interface PageQuery {
  offset: number;
  limit: number;
  sort: SortSpec[];
  filters: Filter[];
  search: string;
}

export type FetchPage = (q: PageQuery) => Promise<RowsPage>;

/** Grid state that survives remounts (tab switches, switching tables). */
export interface GridViewState {
  sort: SortSpec[];
  filters: Filter[];
  search: string;
  widths: Record<string, number>;
  scrollTop: number;
  scrollLeft: number;
}

export function newGridViewState(): GridViewState {
  return { sort: [], filters: [], search: "", widths: {}, scrollTop: 0, scrollLeft: 0 };
}

export const FILTER_OPS: { op: FilterOp; label: string; symbol: string; needsValue: boolean }[] = [
  { op: "eq", label: "equals", symbol: "=", needsValue: true },
  { op: "neq", label: "does not equal", symbol: "≠", needsValue: true },
  { op: "gt", label: "greater than", symbol: ">", needsValue: true },
  { op: "gte", label: "greater than or equal", symbol: "≥", needsValue: true },
  { op: "lt", label: "less than", symbol: "<", needsValue: true },
  { op: "lte", label: "less than or equal", symbol: "≤", needsValue: true },
  { op: "contains", label: "contains", symbol: "contains", needsValue: true },
  { op: "is_null", label: "is null", symbol: "is null", needsValue: false },
  { op: "not_null", label: "is not null", symbol: "is not null", needsValue: false },
];

const opInfo = (op: FilterOp) => FILTER_OPS.find((o) => o.op === op) ?? FILTER_OPS[0];

interface Pt {
  r: number;
  c: number;
}

type Selection =
  | { t: "none" }
  | { t: "rows"; ranges: [number, number][]; anchor: number; active: number }
  | { t: "cells"; anchor: Pt; focus: Pt };

// ---------------------------------------------------------------------------
// Row range helpers (row selections can span millions of rows)
// ---------------------------------------------------------------------------

function normalize(ranges: [number, number][]): [number, number][] {
  const sorted = ranges.map(([a, b]) => [Math.min(a, b), Math.max(a, b)] as [number, number]).sort((x, y) => x[0] - y[0]);
  const out: [number, number][] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
    else out.push([r[0], r[1]]);
  }
  return out;
}

const addRange = (ranges: [number, number][], a: number, b: number) => normalize([...ranges, [a, b]]);

function toggleRow(ranges: [number, number][], r: number): [number, number][] {
  const out: [number, number][] = [];
  let found = false;
  for (const [a, b] of ranges) {
    if (r >= a && r <= b) {
      found = true;
      if (a <= r - 1) out.push([a, r - 1]);
      if (r + 1 <= b) out.push([r + 1, b]);
    } else out.push([a, b]);
  }
  return found ? out : addRange(ranges, r, r);
}

const inRanges = (ranges: [number, number][], r: number) => ranges.some(([a, b]) => r >= a && r <= b);
const rangesCount = (ranges: [number, number][]) => ranges.reduce((n, [a, b]) => n + b - a + 1, 0);

function sameColumns(a: ColumnInfo[], b: ColumnInfo[]): boolean {
  return a.length === b.length && a.every((c, i) => c.name === b[i].name && c.kind === b[i].kind && (c.type === b[i].type || !c.type || !b[i].type));
}

function defaultWidth(c: ColumnInfo): number {
  const base = c.kind === "number" ? 112 : c.kind === "datetime" ? 170 : c.kind === "boolean" ? 92 : c.kind === "text" ? 160 : 180;
  return Math.max(base, Math.min(320, Math.round(c.name.length * 7.2 + 64)));
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

let measureCanvas: HTMLCanvasElement | null = null;
function measureCtx(): CanvasRenderingContext2D | null {
  measureCanvas ??= document.createElement("canvas");
  return measureCanvas.getContext("2d");
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

interface RowProps {
  index: number;
  top: number;
  width: number;
  cells: Cell[] | undefined;
  stale: boolean;
  cols: ColumnInfo[];
  lefts: number[];
  c0: number;
  c1: number;
  rnW: number;
  selected: boolean;
  selC1: number;
  selC2: number;
  activeCol: number;
}

function CellValue({ v, kind }: { v: Cell | undefined; kind: ColumnKind }) {
  if (v == null) return <span className="dg-null">null</span>;
  const text = cellText(v, kind);
  if (kind === "boolean" || typeof v === "boolean") return <span className={`dg-bool ${v ? "t" : "f"}`}>{text}</span>;
  return <>{text}</>;
}

const GridRow = memo(function GridRow({ index, top, width, cells, stale, cols, lefts, c0, c1, rnW, selected, selC1, selC2, activeCol }: RowProps) {
  const items: ReactNode[] = [];
  for (let c = c0; c <= c1; c++) {
    const col = cols[c];
    const v = cells?.[c];
    let cls = "dg-cell";
    if (col.kind === "number") cls += " num";
    if (c >= selC1 && c <= selC2) cls += " sel";
    if (c === activeCol) cls += " active";
    const long = typeof v === "string" && v.length > 24;
    items.push(
      <div key={c} className={cls} data-c={c} style={{ left: rnW + lefts[c], width: lefts[c + 1] - lefts[c] }} title={long ? (v as string) : undefined}>
        {cells ? <CellValue v={v} kind={col.kind} /> : <span className="dg-skel" />}
      </div>,
    );
  }
  return (
    <div
      className={`dg-row${index % 2 ? " odd" : ""}${selected ? " selected" : ""}${stale ? " stale" : ""}`}
      data-r={index}
      style={{ top, width, height: ROW_H }}
    >
      <div className="dg-rn" data-rn="" style={{ width: rnW }}>
        {index + 1}
      </div>
      {items}
    </div>
  );
});

// ---------------------------------------------------------------------------
// Filter popover
// ---------------------------------------------------------------------------

function FilterPopover({
  column,
  current,
  x,
  y,
  onApply,
  onRemove,
  onClose,
  onInspect,
}: {
  column: ColumnInfo;
  current: Filter | undefined;
  x: number;
  y: number;
  onApply: (f: Filter) => void;
  onRemove: () => void;
  onClose: () => void;
  onInspect?: () => void;
}) {
  const numeric = column.kind === "number";
  const [op, setOp] = useState<FilterOp>(current?.op ?? (numeric || column.kind === "boolean" ? "eq" : "contains"));
  const [value, setValue] = useState(current?.value != null ? String(current.value) : "");
  const [invalid, setInvalid] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const needsValue = opInfo(op).needsValue;

  useEffect(() => {
    const down = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    window.addEventListener("mousedown", down, true);
    return () => window.removeEventListener("mousedown", down, true);
  }, [onClose]);

  useEffect(() => {
    (inputRef.current ?? ref.current?.querySelector("select"))?.focus();
  }, []);

  const apply = () => {
    if (!needsValue) return onApply({ column: column.name, op });
    const raw = value.trim();
    if (!raw) return setInvalid("Enter a value");
    if (numeric && op !== "contains") {
      const n = Number(raw.replace(/,/g, ""));
      if (!Number.isFinite(n)) return setInvalid("Enter a number");
      return onApply({ column: column.name, op, value: n });
    }
    onApply({ column: column.name, op, value: raw });
  };

  return (
    <div
      ref={ref}
      className="dg-popover"
      style={{ left: x, top: y }}
      role="dialog"
      aria-label={`Filter ${column.name}`}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onClose();
        } else if (e.key === "Enter") {
          e.preventDefault();
          apply();
        }
      }}
    >
      <div className="dg-popover-title">
        <Funnel size={12} /> Filter <b>{column.name}</b>
        <TypeBadge column={column} />
      </div>
      <select className="dg-select" value={op} onChange={(e) => setOp(e.target.value as FilterOp)} aria-label="Operator">
        {FILTER_OPS.map((o) => (
          <option key={o.op} value={o.op}>
            {o.label}
          </option>
        ))}
      </select>
      {needsValue && (
        <input
          ref={inputRef}
          className="text-input small"
          value={value}
          placeholder={numeric && op !== "contains" ? "Number" : column.kind === "datetime" ? "e.g. 2024-01-31" : "Value"}
          onChange={(e) => {
            setValue(e.target.value);
            setInvalid(null);
          }}
          spellCheck={false}
          aria-label="Value"
        />
      )}
      {invalid && <div className="dg-popover-invalid">{invalid}</div>}
      <div className="dg-popover-actions">
        {onInspect && (
          <button className="btn tiny ghost" onClick={onInspect} title="Open this column in the Columns tab">
            <ScanSearch size={12} /> Inspect
          </button>
        )}
        <span className="spacer" />
        {current && (
          <button className="btn tiny ghost" onClick={onRemove}>
            Remove
          </button>
        )}
        <button className="btn tiny primary" onClick={apply}>
          Apply
        </button>
      </div>
    </div>
  );
}

function filterLabel(f: Filter): string {
  const info = opInfo(f.op);
  return info.needsValue ? `${f.column} ${info.symbol} ${f.value ?? ""}` : `${f.column} ${info.symbol}`;
}

// ---------------------------------------------------------------------------
// Grid
// ---------------------------------------------------------------------------

export interface DataGridProps {
  columns: ColumnInfo[];
  fetchPage: FetchPage;
  /** Change to refetch every page (file changed on disk); view state is kept. */
  reloadKey?: string | number;
  /** Unfiltered row count, when known up front. */
  totalRows?: number | null;
  /** Mutable state object that persists sort/filters/widths/scroll across mounts. */
  viewState?: GridViewState;
  toolbarExtra?: ReactNode;
  statusExtra?: ReactNode;
  onInspectColumn?: (name: string) => void;
}

interface PageEntry {
  rows: Cell[][];
  gen: number;
}

export function DataGrid({ columns, fetchPage, reloadKey = 0, totalRows = null, viewState, toolbarExtra, statusExtra, onInspectColumn }: DataGridProps) {
  const fetchRef = useRef(fetchPage);
  fetchRef.current = fetchPage;

  const [cols, setCols] = useState<ColumnInfo[]>(columns);
  useEffect(() => {
    if (columns.length) setCols((prev) => (sameColumns(prev, columns) ? prev : columns));
  }, [columns]);

  const [sort, setSort] = useState<SortSpec[]>(viewState?.sort ?? []);
  const [filters, setFilters] = useState<Filter[]>(viewState?.filters ?? []);
  const [searchInput, setSearchInput] = useState(viewState?.search ?? "");
  const [search, setSearch] = useState(viewState?.search ?? "");
  const [widthsMap, setWidthsMap] = useState<Record<string, number>>(viewState?.widths ?? {});
  const [scroll, setScroll] = useState({ top: viewState?.scrollTop ?? 0, left: viewState?.scrollLeft ?? 0 });
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [total, setTotal] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [, setTick] = useState(0);
  const [gen, setGen] = useState(0);
  const [sel, setSel] = useState<Selection>({ t: "none" });
  const [flash, setFlash] = useState<string | null>(null);
  const [popover, setPopover] = useState<{ column: string; x: number; y: number } | null>(null);

  const wrapRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const cacheRef = useRef(new Map<number, PageEntry>());
  const genRef = useRef(0);
  const totalGenRef = useRef(-1);
  const errorGenRef = useRef(-1);
  const inflightRef = useRef(false);
  const mountedRef = useRef(true);
  const visRef = useRef({ first: 0, last: -1, total: 0 });
  const queryRef = useRef({ sort, filters, search });
  const pumpTimer = useRef<number | undefined>(undefined);
  const flashTimer = useRef<number | undefined>(undefined);
  const pendingScroll = useRef<{ top: number; left: number } | null>(
    viewState && (viewState.scrollTop || viewState.scrollLeft) ? { top: viewState.scrollTop, left: viewState.scrollLeft } : null,
  );
  const selRef = useRef(sel);
  selRef.current = sel;
  const dragRef = useRef<{ mode: "rows"; base: [number, number][]; anchor: number } | { mode: "cells" } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      window.clearTimeout(pumpTimer.current);
      window.clearTimeout(flashTimer.current);
    };
  }, []);

  // --- Debounced search ----------------------------------------------------
  useEffect(() => {
    const t = window.setTimeout(() => setSearch(searchInput.trim()), 300);
    return () => window.clearTimeout(t);
  }, [searchInput]);

  // --- Paging ----------------------------------------------------------------
  const evict = useCallback(() => {
    const cache = cacheRef.current;
    if (cache.size <= MAX_PAGES) return;
    const { first, last } = visRef.current;
    const center = Math.floor((first + Math.max(first, last)) / 2 / PAGE);
    const keys = [...cache.keys()].sort((a, b) => Math.abs(b - center) - Math.abs(a - center));
    while (cache.size > MAX_PAGES && keys.length) cache.delete(keys.shift()!);
  }, []);

  const pump = useCallback(() => {
    if (inflightRef.current || !mountedRef.current) return;
    const g = genRef.current;
    if (errorGenRef.current === g) return;
    const cache = cacheRef.current;
    const { first, last, total: knownTotal } = visRef.current;
    const pages: number[] = [];
    if (last >= first) {
      for (let p = Math.floor(first / PAGE); p <= Math.floor(last / PAGE); p++) pages.push(p);
      const pre = Math.floor((last + PREFETCH) / PAGE);
      const post = Math.floor(Math.max(0, first - PREFETCH) / PAGE);
      if (!pages.includes(pre)) pages.push(pre);
      if (!pages.includes(post)) pages.push(post);
    }
    if (totalGenRef.current !== g && pages.length === 0) pages.push(0);
    const target = pages.find((p) => cache.get(p)?.gen !== g && (p === 0 || p * PAGE < knownTotal));
    if (target === undefined) return;
    inflightRef.current = true;
    setBusy(true);
    const q = queryRef.current;
    fetchRef
      .current({ offset: target * PAGE, limit: PAGE, sort: q.sort, filters: q.filters, search: q.search })
      .then((res) => {
        markServiceAnswered();
        if (!mountedRef.current || g !== genRef.current) return;
        cache.set(target, { rows: res.rows, gen: g });
        totalGenRef.current = g;
        setTotal(res.total);
        if (res.columns?.length) {
          setCols((prev) =>
            sameColumns(prev, res.columns) ? prev : res.columns.map((c) => (prev.find((p) => p.name === c.name)?.pk ? { ...c, pk: true } : c)),
          );
        }
        setError(null);
        evict();
        setTick((t) => t + 1);
      })
      .catch((err) => {
        markServiceAnswered();
        if (!mountedRef.current || g !== genRef.current) return;
        errorGenRef.current = g;
        setError(errorMessage(err));
      })
      .finally(() => {
        inflightRef.current = false;
        if (!mountedRef.current) return;
        setBusy(false);
        pump();
      });
  }, [evict]);

  const schedulePump = useCallback(
    (delay: number) => {
      window.clearTimeout(pumpTimer.current);
      pumpTimer.current = window.setTimeout(pump, delay);
    },
    [pump],
  );

  const bumpGen = useCallback(() => {
    genRef.current++;
    errorGenRef.current = -1;
    setGen(genRef.current);
  }, []);

  // Query changes: new generation, back to the top, selection cleared.
  const queryKey = useMemo(() => JSON.stringify([sort, filters, search]), [sort, filters, search]);
  const lastQueryKey = useRef(queryKey);
  useEffect(() => {
    queryRef.current = { sort, filters, search };
    if (lastQueryKey.current === queryKey) return;
    lastQueryKey.current = queryKey;
    bumpGen();
    setSel({ t: "none" });
    pendingScroll.current = null;
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    schedulePump(0);
  }, [queryKey, sort, filters, search, bumpGen, schedulePump]);

  // File changed on disk: refetch everything, keep scroll/sort/filters/selection.
  const lastReload = useRef(reloadKey);
  useEffect(() => {
    if (lastReload.current === reloadKey) return;
    lastReload.current = reloadKey;
    bumpGen();
    schedulePump(0);
  }, [reloadKey, bumpGen, schedulePump]);

  // Persist view state for remounts.
  useEffect(() => {
    if (!viewState) return;
    viewState.sort = sort;
    viewState.filters = filters;
    viewState.search = search;
    viewState.widths = widthsMap;
    if (!pendingScroll.current) {
      viewState.scrollTop = scroll.top;
      viewState.scrollLeft = scroll.left;
    }
  }, [viewState, sort, filters, search, widthsMap, scroll]);

  // --- Geometry ----------------------------------------------------------------
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => setSize((s) => (s.w === el.clientWidth && s.h === el.clientHeight ? s : { w: el.clientWidth, h: el.clientHeight }));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const effectiveTotal = total ?? totalRows ?? 0;
  const widths = useMemo(() => cols.map((c) => widthsMap[c.name] ?? defaultWidth(c)), [cols, widthsMap]);
  const lefts = useMemo(() => {
    const a = [0];
    for (const w of widths) a.push(a[a.length - 1] + w);
    return a;
  }, [widths]);
  const totalW = lefts[lefts.length - 1];
  const rnW = Math.round(Math.max(44, 20 + String(Math.max(1, effectiveTotal, totalRows ?? 0)).length * 7.5));
  const canvasW = Math.max(rnW + totalW, size.w);

  const bodyH = Math.max(0, size.h - HEADER_H);
  const virtualH = effectiveTotal * ROW_H;
  const physH = Math.min(virtualH, MAX_PHYS);
  const maxScroll = Math.max(0, physH - bodyH);
  const ratio = virtualH > physH && maxScroll > 0 ? (virtualH - bodyH) / maxScroll : 1;
  const scrollTop = clamp(scroll.top, 0, maxScroll);
  const vTop = scrollTop * ratio;
  const shift = vTop - scrollTop;
  const firstVis = Math.max(0, Math.floor(vTop / ROW_H));
  const lastVis = Math.min(effectiveTotal - 1, Math.floor((vTop + bodyH) / ROW_H));
  const first = Math.max(0, firstVis - OVERSCAN);
  const last = Math.min(effectiveTotal - 1, lastVis + OVERSCAN);

  let c0 = 0;
  while (c0 < cols.length - 1 && lefts[c0 + 1] <= scroll.left) c0++;
  let c1 = c0;
  while (c1 < cols.length - 1 && lefts[c1 + 1] < scroll.left + size.w - rnW) c1++;
  c0 = Math.max(0, c0 - 1);
  c1 = Math.min(cols.length - 1, c1 + 1);

  const geoRef = useRef({ ratio, lefts, rnW, total: effectiveTotal, colCount: cols.length, bodyH, firstVis });
  geoRef.current = { ratio, lefts, rnW, total: effectiveTotal, colCount: cols.length, bodyH, firstVis };

  useLayoutEffect(() => {
    visRef.current = { first: firstVis, last: lastVis, total: effectiveTotal };
  });

  const firstPage = Math.floor(firstVis / PAGE);
  const lastPage = Math.floor(Math.max(firstVis, lastVis) / PAGE);
  useEffect(() => {
    schedulePump(SCROLL_FETCH_DELAY);
  }, [firstPage, lastPage, gen, effectiveTotal, schedulePump]);

  // Restore the scroll position from a previous mount once the canvas is tall enough.
  useLayoutEffect(() => {
    const p = pendingScroll.current;
    const el = scrollRef.current;
    if (!p || !el || effectiveTotal === 0) return;
    if (el.scrollHeight - el.clientHeight >= p.top || totalGenRef.current === genRef.current) {
      el.scrollTop = p.top;
      el.scrollLeft = p.left;
      pendingScroll.current = null;
      setScroll({ top: el.scrollTop, left: el.scrollLeft });
    }
  });

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    setScroll((s) => (s.top === el.scrollTop && s.left === el.scrollLeft ? s : { top: el.scrollTop, left: el.scrollLeft }));
    if (popover) setPopover(null);
  };

  // --- Data access -------------------------------------------------------------
  const rowAt = (i: number): { cells: Cell[] | undefined; stale: boolean } => {
    const page = cacheRef.current.get(Math.floor(i / PAGE));
    if (!page) return { cells: undefined, stale: false };
    return { cells: page.rows[i % PAGE], stale: page.gen !== genRef.current };
  };

  /** Rows for copying: from cache when fresh, otherwise fetched (sync when possible). */
  const loadRows = useCallback((indices: number[]): Map<number, Cell[]> | Promise<Map<number, Cell[]>> => {
    const g = genRef.current;
    const pages = [...new Set(indices.map((i) => Math.floor(i / PAGE)))];
    const have = new Map<number, Cell[][]>();
    const missing: number[] = [];
    for (const p of pages) {
      const e = cacheRef.current.get(p);
      if (e && e.gen === g) have.set(p, e.rows);
      else missing.push(p);
    }
    const build = () => {
      const out = new Map<number, Cell[]>();
      for (const i of indices) {
        const row = have.get(Math.floor(i / PAGE))?.[i % PAGE];
        if (row) out.set(i, row);
      }
      return out;
    };
    if (!missing.length) return build();
    const q = queryRef.current;
    return (async () => {
      for (const p of missing) {
        const res = await fetchRef.current({ offset: p * PAGE, limit: PAGE, sort: q.sort, filters: q.filters, search: q.search });
        have.set(p, res.rows);
      }
      return build();
    })();
  }, []);

  const showFlash = useCallback((msg: string) => {
    setFlash(msg);
    window.clearTimeout(flashTimer.current);
    flashTimer.current = window.setTimeout(() => setFlash(null), 2200);
  }, []);

  const colsRef = useRef(cols);
  colsRef.current = cols;

  const copySelection = useCallback(async () => {
    const s = selRef.current;
    const cs = colsRef.current;
    if (s.t === "none" || !cs.length) return;
    let indices: number[] = [];
    let cA = 0;
    let cB = cs.length - 1;
    let header = false;
    let limited = false;
    if (s.t === "cells") {
      const r1 = Math.min(s.anchor.r, s.focus.r);
      const r2 = Math.max(s.anchor.r, s.focus.r);
      cA = Math.min(s.anchor.c, s.focus.c);
      cB = Math.max(s.anchor.c, s.focus.c);
      for (let r = r1; r <= r2 && indices.length < COPY_LIMIT; r++) indices.push(r);
      limited = r2 - r1 + 1 > COPY_LIMIT;
    } else {
      header = true;
      outer: for (const [a, b] of s.ranges) {
        for (let r = a; r <= b; r++) {
          if (indices.length >= COPY_LIMIT) {
            limited = true;
            break outer;
          }
          indices.push(r);
        }
      }
    }
    if (!indices.length) return;
    const make = (rows: Map<number, Cell[]>) => {
      const lines: string[] = [];
      if (header) lines.push(cs.slice(cA, cB + 1).map((c) => copyText(c.name)).join("\t"));
      for (const i of indices) {
        const row = rows.get(i);
        if (!row) continue;
        lines.push(row.slice(cA, cB + 1).map((v) => copyText(v)).join("\t"));
      }
      return lines.join("\n");
    };
    const what = s.t === "cells" ? `${fmtInt(indices.length * (cB - cA + 1))} cells` : `${fmtInt(indices.length)} rows`;
    try {
      const loaded = loadRows(indices);
      if (!(loaded instanceof Promise)) {
        await navigator.clipboard.writeText(make(loaded));
      } else {
        setFlash("Copying…");
        const text = loaded.then(make);
        if (typeof ClipboardItem !== "undefined" && navigator.clipboard.write) {
          await navigator.clipboard.write([new ClipboardItem({ "text/plain": text.then((t) => new Blob([t], { type: "text/plain" })) })]);
        } else {
          await navigator.clipboard.writeText(await text);
        }
      }
      showFlash(limited ? `Copied first ${fmtInt(COPY_LIMIT)} rows` : `Copied ${what}`);
    } catch (err) {
      showFlash(`Copy failed: ${errorMessage(err)}`);
    }
  }, [loadRows, showFlash]);

  // --- Selection & keyboard ------------------------------------------------------
  const pointAt = useCallback((clientX: number, clientY: number): Pt | null => {
    const el = scrollRef.current;
    const g = geoRef.current;
    if (!el || !g.total || !g.colCount) return null;
    const rect = el.getBoundingClientRect();
    const y = clientY - rect.top - HEADER_H + el.scrollTop * g.ratio;
    const x = clientX - rect.left - g.rnW + el.scrollLeft;
    const r = clamp(Math.floor(y / ROW_H), 0, g.total - 1);
    let c = 0;
    while (c < g.colCount - 1 && g.lefts[c + 1] <= x) c++;
    return { r, c };
  }, []);

  const ensureVisible = useCallback((r: number, c: number | null) => {
    const el = scrollRef.current;
    if (!el) return;
    const g = geoRef.current;
    const bh = el.clientHeight - HEADER_H;
    const top = el.scrollTop * g.ratio;
    const y = r * ROW_H;
    if (y < top) el.scrollTop = y / g.ratio;
    else if (y + ROW_H > top + bh) el.scrollTop = Math.ceil((y + ROW_H - bh) / g.ratio);
    if (c != null) {
      const x0 = g.lefts[c];
      const x1 = g.lefts[c + 1];
      const vw = el.clientWidth - g.rnW;
      if (x0 < el.scrollLeft) el.scrollLeft = x0;
      else if (x1 > el.scrollLeft + vw) el.scrollLeft = Math.min(x0, x1 - vw);
    }
  }, []);

  useEffect(() => {
    const move = (e: MouseEvent) => {
      const d = dragRef.current;
      const el = scrollRef.current;
      if (!d || !el) return;
      const rect = el.getBoundingClientRect();
      if (e.clientY > rect.bottom - 12) el.scrollTop += ROW_H;
      else if (e.clientY < rect.top + HEADER_H + 6) el.scrollTop -= ROW_H;
      if (d.mode === "cells") {
        if (e.clientX > rect.right - 12) el.scrollLeft += 30;
        else if (e.clientX < rect.left + geoRef.current.rnW + 6) el.scrollLeft -= 30;
      }
      const pt = pointAt(e.clientX, e.clientY);
      if (!pt) return;
      setSel((prev) => {
        if (d.mode === "cells" && prev.t === "cells") return prev.focus.r === pt.r && prev.focus.c === pt.c ? prev : { ...prev, focus: pt };
        if (d.mode === "rows" && prev.t === "rows") return prev.active === pt.r ? prev : { ...prev, ranges: addRange(d.base, d.anchor, pt.r), active: pt.r };
        return prev;
      });
    };
    const up = () => {
      dragRef.current = null;
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
    return () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
  }, [pointAt]);

  const onBodyMouseDown = (e: ReactMouseEvent) => {
    if (e.button !== 0) return;
    const t = e.target as HTMLElement;
    if (t.closest(".dg-header")) return;
    const rowEl = t.closest<HTMLElement>("[data-r]");
    if (!rowEl) return;
    e.preventDefault();
    scrollRef.current?.focus({ preventScroll: true });
    const r = Number(rowEl.dataset.r);
    const prev = selRef.current;
    const toggle = e.metaKey || e.ctrlKey;
    if (t.closest("[data-rn]") || toggle) {
      if (e.shiftKey && prev.t === "rows") {
        const base = toggle ? prev.ranges : [];
        setSel({ t: "rows", ranges: addRange(base, prev.anchor, r), anchor: prev.anchor, active: r });
        dragRef.current = { mode: "rows", base, anchor: prev.anchor };
      } else if (toggle && prev.t === "rows") {
        setSel({ t: "rows", ranges: toggleRow(prev.ranges, r), anchor: r, active: r });
        dragRef.current = null;
      } else {
        setSel({ t: "rows", ranges: [[r, r]], anchor: r, active: r });
        dragRef.current = { mode: "rows", base: [], anchor: r };
      }
      return;
    }
    const cellEl = t.closest<HTMLElement>("[data-c]");
    if (!cellEl) return;
    const c = Number(cellEl.dataset.c);
    if (e.shiftKey && prev.t === "cells") setSel({ ...prev, focus: { r, c } });
    else setSel({ t: "cells", anchor: { r, c }, focus: { r, c } });
    dragRef.current = { mode: "cells" };
  };

  const selectAll = useCallback(() => {
    const n = geoRef.current.total;
    if (n > 0) setSel({ t: "rows", ranges: [[0, n - 1]], anchor: 0, active: 0 });
  }, []);

  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (e.target !== scrollRef.current) return;
    const mod = e.metaKey || e.ctrlKey;
    const key = e.key;
    if (mod && key.toLowerCase() === "c") {
      e.preventDefault();
      void copySelection();
      return;
    }
    if (mod && key.toLowerCase() === "a") {
      e.preventDefault();
      selectAll();
      return;
    }
    if (mod && key.toLowerCase() === "f") {
      e.preventDefault();
      searchRef.current?.focus();
      searchRef.current?.select();
      return;
    }
    if (key === "Escape") {
      setSel({ t: "none" });
      return;
    }
    const g = geoRef.current;
    if (!g.total || !g.colCount) return;
    const pageRows = Math.max(1, Math.floor(g.bodyH / ROW_H) - 1);
    let dr = 0;
    let dc = 0;
    let absR: number | undefined;
    let absC: number | undefined;
    switch (key) {
      case "ArrowDown":
        if (mod) absR = g.total - 1;
        else dr = 1;
        break;
      case "ArrowUp":
        if (mod) absR = 0;
        else dr = -1;
        break;
      case "ArrowRight":
        if (mod) absC = g.colCount - 1;
        else dc = 1;
        break;
      case "ArrowLeft":
        if (mod) absC = 0;
        else dc = -1;
        break;
      case "PageDown":
        dr = pageRows;
        break;
      case "PageUp":
        dr = -pageRows;
        break;
      case "Home":
        absC = 0;
        if (mod) absR = 0;
        break;
      case "End":
        absC = g.colCount - 1;
        if (mod) absR = g.total - 1;
        break;
      default:
        return;
    }
    e.preventDefault();
    const s = selRef.current;
    if (s.t === "rows" && dc === 0 && absC === undefined) {
      const r = clamp(absR ?? s.active + dr, 0, g.total - 1);
      if (e.shiftKey) setSel({ t: "rows", ranges: addRange([], s.anchor, r), anchor: s.anchor, active: r });
      else setSel({ t: "rows", ranges: [[r, r]], anchor: r, active: r });
      ensureVisible(r, null);
      return;
    }
    if (s.t === "none") {
      const start = { r: clamp(g.firstVis, 0, g.total - 1), c: 0 };
      setSel({ t: "cells", anchor: start, focus: start });
      ensureVisible(start.r, start.c);
      return;
    }
    const cur = s.t === "cells" ? s.focus : { r: s.active, c: 0 };
    const next = { r: clamp(absR ?? cur.r + dr, 0, g.total - 1), c: clamp(absC ?? cur.c + dc, 0, g.colCount - 1) };
    if (e.shiftKey && s.t === "cells") setSel({ ...s, focus: next });
    else setSel({ t: "cells", anchor: next, focus: next });
    ensureVisible(next.r, next.c);
  };

  // --- Header actions --------------------------------------------------------------
  const toggleSort = (name: string, multi: boolean) => {
    setSort((prev) => {
      const i = prev.findIndex((s) => s.column === name);
      const cur = prev[i];
      const next: SortSpec | null = !cur ? { column: name, desc: false } : !cur.desc ? { column: name, desc: true } : null;
      if (!multi) return next ? [next] : [];
      const copy = [...prev];
      if (i >= 0) {
        if (next) copy[i] = next;
        else copy.splice(i, 1);
      } else if (next) copy.push(next);
      return copy;
    });
  };

  const startResize = (e: ReactMouseEvent, c: number) => {
    e.preventDefault();
    e.stopPropagation();
    const name = cols[c].name;
    const startX = e.clientX;
    const startW = widths[c];
    const move = (ev: MouseEvent) => setWidthsMap((m) => ({ ...m, [name]: Math.max(MIN_COL_W, Math.round(startW + ev.clientX - startX)) }));
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      document.body.classList.remove("dg-resizing");
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
    document.body.classList.add("dg-resizing");
  };

  const autofit = (c: number) => {
    const ctx = measureCtx();
    const el = wrapRef.current;
    if (!ctx || !el) return;
    const col = cols[c];
    ctx.font = `600 12px ${getComputedStyle(el).fontFamily}`;
    let w = ctx.measureText(col.name).width + 70;
    ctx.font = `12px ${getComputedStyle(el).fontFamily}`;
    for (const entry of cacheRef.current.values()) {
      for (const row of entry.rows) {
        const text = cellText(row[c], col.kind);
        if (text) w = Math.max(w, ctx.measureText(text.length > 200 ? text.slice(0, 200) : text).width + 22);
      }
    }
    setWidthsMap((m) => ({ ...m, [col.name]: clamp(Math.ceil(w), 60, 640) }));
  };

  const openFilter = (e: ReactMouseEvent, name: string) => {
    e.stopPropagation();
    const wrap = wrapRef.current;
    const cell = (e.currentTarget as HTMLElement).closest(".dg-hcell");
    if (!wrap || !cell) return;
    const wr = wrap.getBoundingClientRect();
    const cr = cell.getBoundingClientRect();
    const x = clamp(cr.left - wr.left, 4, Math.max(4, wr.width - 268));
    setPopover((p) => (p?.column === name ? null : { column: name, x, y: cr.bottom - wr.top + 2 }));
  };

  const setFilter = (f: Filter) => {
    setFilters((prev) => {
      const i = prev.findIndex((x) => x.column === f.column);
      if (i < 0) return [...prev, f];
      const copy = [...prev];
      copy[i] = f;
      return copy;
    });
    setPopover(null);
    scrollRef.current?.focus({ preventScroll: true });
  };

  const removeFilter = (column: string) => setFilters((prev) => prev.filter((f) => f.column !== column));

  const retry = () => {
    errorGenRef.current = -1;
    setError(null);
    schedulePump(0);
  };

  // --- Render ------------------------------------------------------------------------
  const filtered = filters.length > 0 || search.length > 0;
  const totalKnown = totalGenRef.current === genRef.current;
  const g = genRef.current;
  const hasFresh = [...cacheRef.current.values()].some((p) => p.gen === g);

  let selC1 = -1;
  let selC2 = -2;
  let selR1 = -1;
  let selR2 = -2;
  if (sel.t === "cells") {
    selR1 = Math.min(sel.anchor.r, sel.focus.r);
    selR2 = Math.max(sel.anchor.r, sel.focus.r);
    selC1 = Math.min(sel.anchor.c, sel.focus.c);
    selC2 = Math.max(sel.anchor.c, sel.focus.c);
  }

  const rowEls: ReactNode[] = [];
  if (cols.length) {
    for (let i = first; i <= last; i++) {
      const { cells, stale } = rowAt(i);
      const inCellSel = i >= selR1 && i <= selR2;
      rowEls.push(
        <GridRow
          key={i}
          index={i}
          top={HEADER_H + i * ROW_H - shift}
          width={canvasW}
          cells={cells}
          stale={stale}
          cols={cols}
          lefts={lefts}
          c0={c0}
          c1={c1}
          rnW={rnW}
          selected={sel.t === "rows" && inRanges(sel.ranges, i)}
          selC1={inCellSel ? selC1 : -1}
          selC2={inCellSel ? selC2 : -2}
          activeCol={sel.t === "cells" && sel.focus.r === i ? sel.focus.c : -1}
        />,
      );
    }
  }

  const headerEls: ReactNode[] = [];
  for (let c = c0; c <= c1 && cols.length; c++) {
    const col = cols[c];
    const si = sort.findIndex((s) => s.column === col.name);
    const sorted = si >= 0 ? sort[si] : null;
    const hasFilter = filters.some((f) => f.column === col.name);
    headerEls.push(
      <div
        key={c}
        className={`dg-hcell${col.kind === "number" ? " num" : ""}${sorted ? " sorted" : ""}${selC1 <= c && c <= selC2 ? " sel" : ""}`}
        style={{ left: rnW + lefts[c], width: widths[c] }}
        onClick={(e) => {
          if ((e.target as HTMLElement).closest(".dg-resize, .dg-hfilter")) return;
          toggleSort(col.name, e.shiftKey);
        }}
        title={`${col.name}\n${col.type || col.kind}${col.pk ? " · primary key" : ""}\nClick to sort · Shift-click to add to sort`}
      >
        <div className="dg-hname">
          <span className="dg-hname-text">{col.name}</span>
          {sorted && (
            <span className="dg-sort">
              {sorted.desc ? <ArrowDown size={12} /> : <ArrowUp size={12} />}
              {sort.length > 1 && <sup>{si + 1}</sup>}
            </span>
          )}
          <button
            className={`dg-hfilter${hasFilter ? " on" : ""}`}
            title={hasFilter ? "Edit filter" : "Filter"}
            aria-label={`Filter ${col.name}`}
            onClick={(e) => openFilter(e, col.name)}
          >
            <Funnel size={11} />
          </button>
        </div>
        <div className="dg-htype">
          <TypeBadge column={col} />
          {col.pk && <span className="dg-pk">PK</span>}
        </div>
        <div className="dg-resize" onMouseDown={(e) => startResize(e, c)} onDoubleClick={() => autofit(c)} title="Drag to resize · Double-click to fit" />
      </div>,
    );
  }

  let selLabel: string | null = null;
  if (sel.t === "rows") {
    const n = rangesCount(sel.ranges);
    selLabel = `${fmtInt(n)} row${n === 1 ? "" : "s"} selected`;
  } else if (sel.t === "cells") {
    const rows = selR2 - selR1 + 1;
    const ccount = selC2 - selC1 + 1;
    selLabel = rows * ccount === 1 ? `${cols[sel.focus.c]?.name ?? ""} · row ${fmtInt(sel.focus.r + 1)}` : `${fmtInt(rows * ccount)} cells selected (${fmtInt(rows)} × ${ccount})`;
  }

  const rowsLabel =
    total == null && totalRows == null
      ? "Counting rows…"
      : filtered && totalKnown && total != null
        ? `${fmtInt(total)} of ${totalRows != null ? fmtInt(totalRows) : "?"} rows`
        : `${fmtInt(effectiveTotal)} rows`;

  let overlay: ReactNode = null;
  if (error && !hasFresh) {
    overlay = (
      <div className="dg-overlay">
        <div className="dg-overlay-title">Could not load rows</div>
        <div className="dg-overlay-detail dx-error-text">{error}</div>
        <button className="btn small" onClick={retry}>
          Retry
        </button>
      </div>
    );
  } else if (!cols.length) {
    overlay = (
      <div className="dg-overlay">
        <Spinner size={16} />
      </div>
    );
  } else if (totalKnown && total === 0) {
    overlay = (
      <div className="dg-overlay">
        <div className="dg-overlay-title">{filtered ? "No rows match the current filters" : "No rows"}</div>
        {filtered && (
          <button
            className="btn small"
            onClick={() => {
              setFilters([]);
              setSearchInput("");
              setSearch("");
            }}
          >
            <FunnelX size={13} /> Clear filters
          </button>
        )}
      </div>
    );
  }

  const popCol = popover ? cols.find((c) => c.name === popover.column) : undefined;

  return (
    <div className="dg-root">
      <div className="dg-toolbar">
        <label className="dg-search">
          <Search size={13} />
          <input
            ref={searchRef}
            value={searchInput}
            placeholder="Search all columns"
            spellCheck={false}
            onChange={(e) => setSearchInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                if (searchInput) setSearchInput("");
                else scrollRef.current?.focus();
              } else if (e.key === "Enter") {
                setSearch(searchInput.trim());
              } else if (e.key === "ArrowDown") {
                e.preventDefault();
                scrollRef.current?.focus();
              }
            }}
            aria-label="Search all columns"
          />
          {searchInput && (
            <button className="dg-search-clear" onClick={() => setSearchInput("")} aria-label="Clear search" title="Clear search">
              <X size={12} />
            </button>
          )}
        </label>
        <div className="dg-chips">
          {filters.map((f) => (
            <span key={f.column} className="dg-chip" title={filterLabel(f)}>
              <button
                className="dg-chip-label"
                onClick={(e) => {
                  const wrap = wrapRef.current;
                  if (!wrap) return;
                  const wr = wrap.getBoundingClientRect();
                  const cr = (e.currentTarget as HTMLElement).getBoundingClientRect();
                  setPopover({ column: f.column, x: clamp(cr.left - wr.left, 4, Math.max(4, wr.width - 268)), y: 4 });
                }}
              >
                <Funnel size={10} /> {filterLabel(f)}
              </button>
              <button className="dg-chip-x" onClick={() => removeFilter(f.column)} aria-label={`Remove filter on ${f.column}`}>
                <X size={11} />
              </button>
            </span>
          ))}
          {sort.length > 0 && (
            <span className="dg-chip sort" title="Shift-click headers to sort by several columns">
              <span className="dg-chip-label static">
                Sorted by{" "}
                {sort.map((s, i) => (
                  <span key={s.column}>
                    {i > 0 && ", "}
                    {s.column} {s.desc ? "↓" : "↑"}
                  </span>
                ))}
              </span>
              <button className="dg-chip-x" onClick={() => setSort([])} aria-label="Clear sort">
                <X size={11} />
              </button>
            </span>
          )}
          {filters.length > 1 && (
            <button className="btn tiny ghost" onClick={() => setFilters([])}>
              Clear all
            </button>
          )}
        </div>
        {toolbarExtra}
      </div>
      <div className="dg-wrap" ref={wrapRef}>
        <div
          className="dg-scroll"
          ref={scrollRef}
          tabIndex={0}
          onScroll={onScroll}
          onKeyDown={onKeyDown}
          onMouseDown={onBodyMouseDown}
          aria-label={`Data grid, ${effectiveTotal} rows, ${cols.length} columns. Arrow keys move the selection, ⌘C copies.`}
        >
          <div className="dg-canvas" style={{ width: canvasW, height: HEADER_H + physH }}>
            <div className="dg-header" style={{ width: canvasW, height: HEADER_H }}>
              <div className="dg-corner" style={{ width: rnW, height: HEADER_H }} onClick={selectAll} title="Select all rows (⌘A)">
                #
              </div>
              {headerEls}
            </div>
            {rowEls}
          </div>
        </div>
        {overlay}
        {popover && popCol && (
          <FilterPopover
            key={popover.column}
            column={popCol}
            current={filters.find((f) => f.column === popover.column)}
            x={popover.x}
            y={popover.y}
            onApply={setFilter}
            onRemove={() => {
              removeFilter(popover.column);
              setPopover(null);
            }}
            onClose={() => setPopover(null)}
            onInspect={
              onInspectColumn
                ? () => {
                    setPopover(null);
                    onInspectColumn(popover.column);
                  }
                : undefined
            }
          />
        )}
      </div>
      <div className="dg-status">
        <span>{rowsLabel}</span>
        <span className="dg-dot">·</span>
        <span>
          {fmtInt(cols.length)} column{cols.length === 1 ? "" : "s"}
        </span>
        {statusExtra}
        <span className="spacer" />
        {error && hasFresh && (
          <span className="dg-status-error" title={error}>
            {error}
            <button className="link-btn" onClick={retry}>
              Retry
            </button>
          </span>
        )}
        {flash && <span className="dg-flash">{flash}</span>}
        {selLabel && <span className="dg-sel-label">{selLabel}</span>}
        {busy && <Spinner size={12} />}
      </div>
    </div>
  );
}
