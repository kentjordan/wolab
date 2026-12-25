// Spreadsheet-style renderer for one worksheet: lettered columns, numbered
// rows, Excel number formats, basic styles, merged cells, formula markers and
// a formula bar. Rows are fetched from the service in windows as the user
// scrolls (one request at a time, a few windows cached).
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { Info } from "lucide-react";
import { dataApi, type ExcelCell, type ExcelRange, type SheetInfo } from "../../../lib/dataApi";
import { errorMessage } from "../../../lib/ipc";
import { useStore } from "../../../lib/store";
import { uiStore } from "../../../state/ui";
import { markServiceAnswered, Spinner } from "./common";
import { formatExcelValue, generalNumber } from "./excelFormat";
import { colLetter, fmtInt, fmtNum } from "./format";
import "./data.css";

const ROW_H = 20;
const HEAD_H = 22;
const WINDOW = 1000;
const MAX_WINDOWS = 4;
const COL_LIMIT = 300;
const DEFAULT_COL_W = 64;
const OVERSCAN = 8;
const MAX_PHYS = 8_000_000;
const COPY_LIMIT = 10_000;

interface Pt {
  r: number;
  c: number;
}

export interface SheetMemory {
  scrollTop: number;
  scrollLeft: number;
  anchor: Pt | null;
  focus: Pt | null;
}

export function newSheetMemory(): SheetMemory {
  return { scrollTop: 0, scrollLeft: 0, anchor: null, focus: null };
}

type Meta = Pick<ExcelRange, "maxRow" | "maxColumn" | "merged" | "columnWidths" | "readOnlyMode">;
type Merge = ExcelRange["merged"][number];

interface WindowEntry {
  rows: ExcelCell[][];
  gen: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

// --- Colors: keep workbook colors readable on the app's theme -----------------
function luminance(hex: string): number | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return null;
  const n = parseInt(m[1], 16);
  const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
}

const contrast = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

function textColor(s: ExcelCell["s"], dark: boolean): string | undefined {
  if (s?.bg) {
    const bg = luminance(s.bg);
    if (bg == null) return s.color;
    const fg = s.color ? luminance(s.color) : null;
    if (fg != null && contrast(fg, bg) >= 2.2) return s.color;
    return bg > 0.35 ? "#1d1d1f" : "#f4f4f5";
  }
  if (s?.color) {
    const fg = luminance(s.color);
    const page = dark ? 0.011 : 0.98;
    if (fg == null || contrast(fg, page) >= 2.4) return s.color;
    return `color-mix(in srgb, ${s.color} 45%, var(--text))`;
  }
  return undefined;
}

function rawText(cell: ExcelCell | undefined): string {
  if (!cell) return "";
  if (cell.formula) return cell.formula;
  const v = cell.v;
  if (v == null) return "";
  if (typeof v === "number") return generalNumber(v);
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  if (typeof v === "string") return /^\d{4}-\d{2}-\d{2}T/.test(v) ? v.replace("T", " ").replace(/ 00:00:00$/, "") : v;
  return JSON.stringify(v);
}

function displayText(cell: ExcelCell | undefined): string {
  if (!cell) return "";
  if (cell.v == null && cell.formula) return cell.formula;
  return formatExcelValue(cell.v, cell.f).text;
}

export function SheetGrid({ path, sheet, reloadKey, memory }: { path: string; sheet: SheetInfo; reloadKey: string | number; memory: SheetMemory }) {
  const dark = useStore(uiStore, (s) => s.theme) !== "light";
  const [meta, setMeta] = useState<Meta | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [, setTick] = useState(0);
  const [gen, setGen] = useState(0);
  const [scroll, setScroll] = useState({ top: memory.scrollTop, left: memory.scrollLeft });
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [anchor, setAnchor] = useState<Pt | null>(memory.anchor);
  const [focus, setFocus] = useState<Pt | null>(memory.focus);
  const [flash, setFlash] = useState<string | null>(null);

  const scrollRef = useRef<HTMLDivElement>(null);
  const cacheRef = useRef(new Map<number, WindowEntry>());
  const genRef = useRef(0);
  const errorGenRef = useRef(-1);
  const metaGenRef = useRef(-1);
  const inflightRef = useRef(false);
  const mountedRef = useRef(true);
  const visRef = useRef({ first: 0, last: -1, used: sheet.rows });
  const pumpTimer = useRef<number | undefined>(undefined);
  const flashTimer = useRef<number | undefined>(undefined);
  const pendingScroll = useRef(memory.scrollTop || memory.scrollLeft ? { top: memory.scrollTop, left: memory.scrollLeft } : null);
  const dragRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      window.clearTimeout(pumpTimer.current);
      window.clearTimeout(flashTimer.current);
    };
  }, []);

  useEffect(() => {
    memory.anchor = anchor;
    memory.focus = focus;
    if (!pendingScroll.current) {
      memory.scrollTop = scroll.top;
      memory.scrollLeft = scroll.left;
    }
  }, [memory, anchor, focus, scroll]);

  // --- Fetching -----------------------------------------------------------------
  const pump = useCallback(() => {
    if (inflightRef.current || !mountedRef.current) return;
    const g = genRef.current;
    if (errorGenRef.current === g) return;
    const { first, last, used } = visRef.current;
    const wins: number[] = [];
    const end = Math.min(last, used - 1);
    for (let w = Math.floor(first / WINDOW); w <= Math.floor(Math.max(first, end) / WINDOW); w++) if (w * WINDOW < Math.max(used, 1)) wins.push(w);
    if (metaGenRef.current !== g && !wins.length) wins.push(0);
    const target = wins.find((w) => cacheRef.current.get(w)?.gen !== g);
    if (target === undefined) return;
    inflightRef.current = true;
    setBusy(true);
    dataApi
      .excelRange(path, sheet.name, target * WINDOW, WINDOW, COL_LIMIT)
      .then((res) => {
        markServiceAnswered();
        if (!mountedRef.current || g !== genRef.current) return;
        cacheRef.current.set(target, { rows: res.rows, gen: g });
        metaGenRef.current = g;
        setMeta({ maxRow: res.maxRow, maxColumn: res.maxColumn, merged: res.merged, columnWidths: res.columnWidths, readOnlyMode: res.readOnlyMode });
        setError(null);
        const cache = cacheRef.current;
        if (cache.size > MAX_WINDOWS) {
          const center = Math.floor(visRef.current.first / WINDOW);
          const keys = [...cache.keys()].sort((a, b) => Math.abs(b - center) - Math.abs(a - center));
          while (cache.size > MAX_WINDOWS && keys.length) cache.delete(keys.shift()!);
        }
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
  }, [path, sheet.name]);

  const schedulePump = useCallback(
    (delay: number) => {
      window.clearTimeout(pumpTimer.current);
      pumpTimer.current = window.setTimeout(pump, delay);
    },
    [pump],
  );

  const lastReload = useRef(reloadKey);
  useEffect(() => {
    if (lastReload.current === reloadKey) return;
    lastReload.current = reloadKey;
    genRef.current++;
    errorGenRef.current = -1;
    setGen(genRef.current);
    schedulePump(0);
  }, [reloadKey, schedulePump]);

  // --- Geometry -------------------------------------------------------------------
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => setSize((s) => (s.w === el.clientWidth && s.h === el.clientHeight ? s : { w: el.clientWidth, h: el.clientHeight }));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const usedRows = Math.max(0, meta?.maxRow ?? sheet.rows);
  const usedCols = Math.min(COL_LIMIT, Math.max(0, meta?.maxColumn ?? sheet.columns));
  const gutterW = Math.round(Math.max(40, 16 + String(Math.max(usedRows, 1)).length * 7.5));
  const widthOf = (c: number) => {
    const w = meta?.columnWidths?.[String(c)];
    return w != null ? Math.max(0, Math.round(w * 7 + 5)) : DEFAULT_COL_W;
  };
  // Pad the used range with empty rows/columns so the sheet fills the view.
  const bodyH = Math.max(0, size.h - HEAD_H);
  const displayRows = Math.max(usedRows, Math.ceil(bodyH / ROW_H));
  const lefts: number[] = [0];
  let displayCols = 0;
  while (displayCols < Math.max(usedCols, 1) || (lefts[displayCols] < size.w - gutterW && displayCols < COL_LIMIT)) {
    lefts.push(lefts[displayCols] + widthOf(displayCols));
    displayCols++;
  }
  const totalW = lefts[displayCols];

  const virtualH = displayRows * ROW_H;
  const physH = Math.min(virtualH, MAX_PHYS);
  const maxScroll = Math.max(0, physH - bodyH);
  const ratio = virtualH > physH && maxScroll > 0 ? (virtualH - bodyH) / maxScroll : 1;
  const scrollTop = clamp(scroll.top, 0, maxScroll);
  const vTop = scrollTop * ratio;
  const shift = vTop - scrollTop;
  const firstVis = Math.floor(vTop / ROW_H);
  const lastVis = Math.min(displayRows - 1, Math.floor((vTop + bodyH) / ROW_H));
  const first = Math.max(0, firstVis - OVERSCAN);
  const last = Math.min(displayRows - 1, lastVis + OVERSCAN);
  let c0 = 0;
  while (c0 < displayCols - 1 && lefts[c0 + 1] <= scroll.left) c0++;
  let c1 = c0;
  while (c1 < displayCols - 1 && lefts[c1 + 1] < scroll.left + size.w - gutterW) c1++;
  c0 = Math.max(0, c0 - 1);
  c1 = Math.min(displayCols - 1, c1 + 1);
  const rowTop = (r: number) => r * ROW_H - shift;

  const geoRef = useRef({ ratio, lefts, gutterW, displayRows, displayCols, usedRows, usedCols, bodyH, firstVis });
  geoRef.current = { ratio, lefts, gutterW, displayRows, displayCols, usedRows, usedCols, bodyH, firstVis };

  useLayoutEffect(() => {
    visRef.current = { first: firstVis, last: lastVis, used: usedRows };
  });

  const firstWin = Math.floor(firstVis / WINDOW);
  const lastWin = Math.floor(Math.max(firstVis, lastVis) / WINDOW);
  useEffect(() => {
    schedulePump(60);
  }, [firstWin, lastWin, gen, usedRows, schedulePump]);

  useLayoutEffect(() => {
    const p = pendingScroll.current;
    const el = scrollRef.current;
    if (!p || !el || !meta) return;
    el.scrollTop = p.top;
    el.scrollLeft = p.left;
    pendingScroll.current = null;
    setScroll({ top: el.scrollTop, left: el.scrollLeft });
  });

  const onScroll = () => {
    const el = scrollRef.current;
    if (el) setScroll((s) => (s.top === el.scrollTop && s.left === el.scrollLeft ? s : { top: el.scrollTop, left: el.scrollLeft }));
  };

  // --- Data access ----------------------------------------------------------------
  const cellAt = (r: number, c: number): ExcelCell | undefined => cacheRef.current.get(Math.floor(r / WINDOW))?.rows[r % WINDOW]?.[c];
  const rowLoaded = (r: number) => r >= usedRows || cacheRef.current.has(Math.floor(r / WINDOW));

  // --- Selection --------------------------------------------------------------------
  const pointAt = useCallback((clientX: number, clientY: number): Pt | null => {
    const el = scrollRef.current;
    const g = geoRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    const y = clientY - rect.top - HEAD_H + el.scrollTop * g.ratio;
    const x = clientX - rect.left - g.gutterW + el.scrollLeft;
    let c = 0;
    while (c < g.displayCols - 1 && g.lefts[c + 1] <= x) c++;
    return { r: clamp(Math.floor(y / ROW_H), 0, g.displayRows - 1), c };
  }, []);

  const ensureVisible = useCallback((p: Pt) => {
    const el = scrollRef.current;
    if (!el) return;
    const g = geoRef.current;
    const top = el.scrollTop * g.ratio;
    const bh = el.clientHeight - HEAD_H;
    const y = p.r * ROW_H;
    if (y < top) el.scrollTop = y / g.ratio;
    else if (y + ROW_H > top + bh) el.scrollTop = Math.ceil((y + ROW_H - bh) / g.ratio);
    const x0 = g.lefts[p.c];
    const x1 = g.lefts[p.c + 1];
    const vw = el.clientWidth - g.gutterW;
    if (x0 < el.scrollLeft) el.scrollLeft = x0;
    else if (x1 > el.scrollLeft + vw) el.scrollLeft = Math.min(x0, x1 - vw);
  }, []);

  useEffect(() => {
    const move = (e: MouseEvent) => {
      if (!dragRef.current) return;
      const el = scrollRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (e.clientY > rect.bottom - 12) el.scrollTop += ROW_H;
      else if (e.clientY < rect.top + HEAD_H + 6) el.scrollTop -= ROW_H;
      if (e.clientX > rect.right - 12) el.scrollLeft += 30;
      else if (e.clientX < rect.left + geoRef.current.gutterW + 6) el.scrollLeft -= 30;
      const p = pointAt(e.clientX, e.clientY);
      if (p) setFocus((f) => (f && f.r === p.r && f.c === p.c ? f : p));
    };
    const up = () => {
      dragRef.current = false;
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
    return () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
  }, [pointAt]);

  const onMouseDown = (e: ReactMouseEvent) => {
    if (e.button !== 0) return;
    const t = e.target as HTMLElement;
    scrollRef.current?.focus({ preventScroll: true });
    const g = geoRef.current;
    const lastRow = Math.max(0, g.usedRows - 1);
    const lastCol = Math.max(0, g.usedCols - 1);
    const ch = t.closest<HTMLElement>("[data-col]");
    if (ch) {
      e.preventDefault();
      const c = Number(ch.dataset.col);
      setAnchor({ r: 0, c: e.shiftKey && anchor ? anchor.c : c });
      setFocus({ r: lastRow, c });
      return;
    }
    const rh = t.closest<HTMLElement>("[data-row]");
    if (rh) {
      e.preventDefault();
      const r = Number(rh.dataset.row);
      setAnchor({ r: e.shiftKey && anchor ? anchor.r : r, c: 0 });
      setFocus({ r, c: lastCol });
      return;
    }
    if (t.closest(".xl-corner")) {
      e.preventDefault();
      setAnchor({ r: 0, c: 0 });
      setFocus({ r: lastRow, c: lastCol });
      return;
    }
    if (!t.closest(".xl-cells")) return;
    e.preventDefault();
    const p = pointAt(e.clientX, e.clientY);
    if (!p) return;
    if (e.shiftKey && anchor) setFocus(p);
    else {
      setAnchor(p);
      setFocus(p);
    }
    dragRef.current = true;
  };

  const showFlash = (msg: string) => {
    setFlash(msg);
    window.clearTimeout(flashTimer.current);
    flashTimer.current = window.setTimeout(() => setFlash(null), 2200);
  };

  const selRect = anchor && focus ? { r1: Math.min(anchor.r, focus.r), r2: Math.max(anchor.r, focus.r), c1: Math.min(anchor.c, focus.c), c2: Math.max(anchor.c, focus.c) } : null;

  const copy = async () => {
    if (!selRect) return;
    const lines: string[] = [];
    let missing = false;
    const r2 = Math.min(selRect.r2, selRect.r1 + COPY_LIMIT - 1);
    for (let r = selRect.r1; r <= r2; r++) {
      if (!rowLoaded(r)) {
        missing = true;
        continue;
      }
      const vals: string[] = [];
      for (let c = selRect.c1; c <= selRect.c2; c++) vals.push(displayText(cellAt(r, c)).replace(/[\t\r\n]+/g, " "));
      lines.push(vals.join("\t"));
    }
    try {
      await navigator.clipboard.writeText(lines.join("\n"));
      showFlash(missing ? `Copied ${fmtInt(lines.length)} loaded rows` : `Copied ${fmtInt(lines.length * (selRect.c2 - selRect.c1 + 1))} cells`);
    } catch (err) {
      showFlash(`Copy failed: ${errorMessage(err)}`);
    }
  };

  const onKeyDown = (e: ReactKeyboardEvent) => {
    const mod = e.metaKey || e.ctrlKey;
    const g = geoRef.current;
    if (mod && e.key.toLowerCase() === "c") {
      e.preventDefault();
      void copy();
      return;
    }
    if (mod && e.key.toLowerCase() === "a") {
      e.preventDefault();
      setAnchor({ r: 0, c: 0 });
      setFocus({ r: Math.max(0, g.usedRows - 1), c: Math.max(0, g.usedCols - 1) });
      return;
    }
    if (e.key === "Escape") {
      if (focus) setAnchor(focus);
      return;
    }
    const pageRows = Math.max(1, Math.floor(g.bodyH / ROW_H) - 1);
    const cur = focus ?? { r: clamp(g.firstVis, 0, g.displayRows - 1), c: 0 };
    let next: Pt | null = null;
    switch (e.key) {
      case "ArrowDown":
        next = { r: mod ? Math.max(0, g.usedRows - 1) : cur.r + 1, c: cur.c };
        break;
      case "ArrowUp":
        next = { r: mod ? 0 : cur.r - 1, c: cur.c };
        break;
      case "ArrowRight":
      case "Tab":
        if (e.key === "Tab" && e.shiftKey) next = { r: cur.r, c: cur.c - 1 };
        else next = { r: cur.r, c: mod ? Math.max(0, g.usedCols - 1) : cur.c + 1 };
        break;
      case "ArrowLeft":
        next = { r: cur.r, c: mod ? 0 : cur.c - 1 };
        break;
      case "Enter":
        next = { r: cur.r + (e.shiftKey ? -1 : 1), c: cur.c };
        break;
      case "PageDown":
        next = { r: cur.r + pageRows, c: cur.c };
        break;
      case "PageUp":
        next = { r: cur.r - pageRows, c: cur.c };
        break;
      case "Home":
        next = { r: mod ? 0 : cur.r, c: 0 };
        break;
      case "End":
        next = { r: mod ? Math.max(0, g.usedRows - 1) : cur.r, c: Math.max(0, g.usedCols - 1) };
        break;
      default:
        return;
    }
    e.preventDefault();
    const p = { r: clamp(next.r, 0, g.displayRows - 1), c: clamp(next.c, 0, g.displayCols - 1) };
    if (e.shiftKey && e.key.startsWith("Arrow") && anchor) setFocus(p);
    else {
      setAnchor(p);
      setFocus(p);
    }
    ensureVisible(p);
  };

  // --- Render -------------------------------------------------------------------------
  const merged = meta?.merged ?? [];
  const visibleMerges: Merge[] = [];
  const covered = new Set<number>();
  const mergeAt = new Map<number, Merge>();
  for (const m of merged) {
    if (m.r2 < first || m.r1 > last || m.c2 < c0 || m.c1 > c1) continue;
    visibleMerges.push(m);
    mergeAt.set(m.r1 * 100000 + m.c1, m);
    for (let r = Math.max(m.r1, first); r <= Math.min(m.r2, last); r++)
      for (let c = Math.max(m.c1, c0); c <= Math.min(m.c2, c1); c++) if (r !== m.r1 || c !== m.c1) covered.add(r * 100000 + c);
  }

  const renderCell = (r: number, c: number, cell: ExcelCell | undefined, rect: { left: number; top: number; width: number; height: number }, extraClass = ""): ReactNode => {
    const s = cell?.s;
    const formulaOnly = cell != null && cell.v == null && !!cell.formula;
    const fv = cell ? formatExcelValue(cell.v, cell.f) : { text: "", kind: "empty" as const };
    const align = s?.align ?? (fv.kind === "number" || fv.kind === "date" ? "right" : fv.kind === "bool" || fv.kind === "error" ? "center" : undefined);
    const style: CSSProperties = {
      ...rect,
      textAlign: align,
      fontWeight: s?.b ? 700 : undefined,
      fontStyle: s?.i ? "italic" : undefined,
      textDecoration: s?.u ? "underline" : undefined,
      background: s?.bg,
      color: textColor(s, dark),
    };
    const cls = `xl-cell${fv.kind === "number" || fv.kind === "date" ? " num" : ""}${fv.kind === "bool" ? " bool" : ""}${fv.kind === "error" ? " err" : ""}${cell?.formula ? " formula" : ""}${extraClass}`;
    return (
      <div key={`${r}:${c}`} className={cls} style={style} title={cell?.formula ? cell.formula : fv.text.length > 30 ? fv.text : undefined}>
        {extraClass.includes("merged") ? <span>{formulaOnly ? <span className="xl-formula-text">{cell!.formula}</span> : fv.text}</span> : formulaOnly ? <span className="xl-formula-text">{cell!.formula}</span> : fv.text}
      </div>
    );
  };

  const cellEls: ReactNode[] = [];
  for (let r = first; r <= last && r < displayRows; r++) {
    if (!rowLoaded(r)) {
      cellEls.push(<div key={`sk${r}`} className="xl-skel" style={{ left: lefts[c0] + 6, top: rowTop(r) + 7, width: Math.min(120, lefts[c1 + 1] - lefts[c0] - 12) }} />);
      continue;
    }
    if (r >= usedRows) continue;
    for (let c = c0; c <= c1; c++) {
      const key = r * 100000 + c;
      if (covered.has(key) || mergeAt.has(key)) continue;
      const cell = cellAt(r, c);
      if (!cell || (cell.v == null && !cell.formula && !cell.s?.bg)) continue;
      let width = lefts[c + 1] - lefts[c];
      let extra = "";
      // Let left-aligned text spill into empty neighbors, like Excel.
      const fv = formatExcelValue(cell.v, cell.f);
      if (fv.kind === "text" && (!cell.s?.align || cell.s.align === "left") && fv.text.length * 7 + 8 > width) {
        let k = c + 1;
        while (k < displayCols && k <= c + 12 && width < fv.text.length * 7 + 8) {
          const nb = cellAt(r, k);
          if ((nb && (nb.v != null || nb.formula || nb.s?.bg)) || covered.has(r * 100000 + k) || mergeAt.has(r * 100000 + k)) break;
          width += lefts[k + 1] - lefts[k];
          k++;
        }
        if (k > c + 1) extra = " spill";
      }
      cellEls.push(renderCell(r, c, cell, { left: lefts[c], top: rowTop(r), width: width - 1, height: ROW_H - 1 }, extra));
    }
  }
  for (const m of visibleMerges) {
    const cell = rowLoaded(m.r1) ? cellAt(m.r1, m.c1) : undefined;
    cellEls.push(
      renderCell(
        m.r1,
        m.c1,
        cell,
        { left: lefts[m.c1], top: rowTop(m.r1), width: (lefts[Math.min(m.c2 + 1, displayCols)] ?? totalW) - lefts[m.c1] - 1, height: (m.r2 - m.r1 + 1) * ROW_H - 1 },
        " merged",
      ),
    );
  }

  const gridLines: ReactNode[] = [];
  for (let c = c0; c <= c1; c++) gridLines.push(<div key={c} className="xl-vline" style={{ left: lefts[c + 1] - 1, top: scrollTop, height: bodyH }} />);

  const colHeads: ReactNode[] = [];
  for (let c = c0; c <= c1; c++) {
    const on = selRect && c >= selRect.c1 && c <= selRect.c2;
    colHeads.push(
      <div key={c} className={`xl-ch${on ? " sel" : ""}`} data-col={c} style={{ left: gutterW + lefts[c], width: lefts[c + 1] - lefts[c], height: HEAD_H }}>
        {colLetter(c)}
      </div>,
    );
  }
  const rowHeads: ReactNode[] = [];
  for (let r = first; r <= last; r++) {
    const on = selRect && r >= selRect.r1 && r <= selRect.r2;
    rowHeads.push(
      <div key={r} className={`xl-rh${on ? " sel" : ""}`} data-row={r} style={{ top: rowTop(r), width: gutterW, height: ROW_H }}>
        {r + 1}
      </div>,
    );
  }

  // Formula bar + selection summary.
  const active = focus ? cellAt(focus.r, focus.c) : undefined;
  const ref = selRect
    ? selRect.r1 === selRect.r2 && selRect.c1 === selRect.c2
      ? `${colLetter(selRect.c1)}${selRect.r1 + 1}`
      : `${colLetter(selRect.c1)}${selRect.r1 + 1}:${colLetter(selRect.c2)}${selRect.r2 + 1}`
    : "";
  let summary: string | null = null;
  if (selRect && (selRect.r2 > selRect.r1 || selRect.c2 > selRect.c1)) {
    let count = 0;
    let nums = 0;
    let sum = 0;
    let scanned = 0;
    for (let r = selRect.r1; r <= Math.min(selRect.r2, usedRows - 1) && scanned < 200_000; r++) {
      if (!rowLoaded(r)) continue;
      for (let c = selRect.c1; c <= selRect.c2; c++, scanned++) {
        const v = cellAt(r, c)?.v;
        if (v == null || v === "") continue;
        count++;
        if (typeof v === "number") {
          nums++;
          sum += v;
        }
      }
    }
    summary = nums ? `Count ${fmtInt(count)} · Sum ${fmtNum(sum)} · Average ${fmtNum(sum / nums)}` : `Count ${fmtInt(count)}`;
  }

  const canvasW = Math.max(gutterW + totalW, size.w);
  return (
    <div className="dx-fill">
      <div className="xl-formula">
        <div className="xl-ref" title="Selected cell">
          {ref}
        </div>
        <div className={`xl-fx${active?.formula ? " on" : ""}`} title={active?.formula ? "Formula" : "Value"}>
          fx
        </div>
        <div className="xl-content" title={rawText(active)}>
          {rawText(active)}
        </div>
        {flash ? <span className="dg-flash" style={{ padding: "0 10px" }}>{flash}</span> : summary && <span className="dx-tabs-info" style={{ padding: "0 10px" }}>{summary}</span>}
        {busy && (
          <span style={{ padding: "0 8px", display: "inline-flex" }}>
            <Spinner size={12} />
          </span>
        )}
      </div>
      {meta?.readOnlyMode && (
        <div className="xl-note">
          <Info size={13} /> Large workbook opened in fast read-only mode: cell styles, merged cells, formulas and column widths are not shown.
        </div>
      )}
      {meta && meta.maxColumn > COL_LIMIT && (
        <div className="xl-note">
          <Info size={13} /> Showing the first {COL_LIMIT} of {fmtInt(meta.maxColumn)} columns. Use Table view to explore every column.
        </div>
      )}
      {error && (
        <div className="xl-note" style={{ color: "var(--danger)" }}>
          <span className="dx-error-text" style={{ flex: 1 }}>
            {error}
          </span>
          <button
            className="btn tiny"
            onClick={() => {
              errorGenRef.current = -1;
              setError(null);
              schedulePump(0);
            }}
          >
            Retry
          </button>
        </div>
      )}
      <div className="dx-fill">
        <div className="xl-scroll" ref={scrollRef} tabIndex={0} onScroll={onScroll} onKeyDown={onKeyDown} onMouseDown={onMouseDown} aria-label={`Sheet ${sheet.name}. Arrow keys move the selection, ⌘C copies.`}>
          <div className="xl-canvas" style={{ width: canvasW, height: HEAD_H + physH }}>
            <div className="xl-colhead" style={{ width: canvasW, height: HEAD_H }}>
              <div className="xl-corner" style={{ width: gutterW, height: HEAD_H }} title="Select all" />
              {colHeads}
            </div>
            <div className="xl-gutter" style={{ width: gutterW, height: physH }}>
              {rowHeads}
            </div>
            <div
              className="xl-cells"
              style={{
                left: gutterW,
                top: HEAD_H,
                width: totalW,
                height: physH,
                backgroundPositionY: `${-(shift % ROW_H)}px`,
              }}
            >
              {gridLines}
              {cellEls}
              {selRect && (
                <div
                  className="xl-selrect"
                  style={{
                    left: lefts[selRect.c1] - 1,
                    top: rowTop(selRect.r1) - 1,
                    width: (lefts[Math.min(selRect.c2 + 1, displayCols)] ?? totalW) - lefts[selRect.c1] + 1,
                    height: (selRect.r2 - selRect.r1 + 1) * ROW_H + 1,
                  }}
                />
              )}
            </div>
          </div>
        </div>
        {!meta && !error && (
          <div className="dg-overlay" style={{ top: HEAD_H }}>
            <Spinner size={16} />
          </div>
        )}
      </div>
    </div>
  );
}
