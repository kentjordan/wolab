// PDF document view (PDF.js): continuous scrolling with lazily rendered pages,
// page navigation, zoom (fit width / fit page / custom, ⌘-wheel, pinch), text
// selection, search with highlighted hits, links, a lazy thumbnail sidebar and
// fullscreen. Reused by the PDF, converted-document and PPTX-fallback viewers.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { ChevronLeft, ChevronRight, Lock, Maximize, Minimize, PanelLeft, ZoomIn, ZoomOut } from "lucide-react";
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from "pdfjs-dist/legacy/build/pdf.mjs";
import type { TextContent, TextItem } from "pdfjs-dist/types/src/display/api";
import { PreviewToolbar, ToolbarButton, ToolbarSeparator } from "../PreviewToolbar";
import { SearchBox } from "../shared/SearchBox";
import { useFullscreen } from "../shared/useFullscreen";
import { useKeptRef, useKeptState } from "../shared/useKept";
import { ErrorState, LoadingState, ReloadBar } from "../shared/ViewerStates";
import { clamp, isTypingTarget, openExternal, queryRegExp } from "../shared/util";
import { CSS_UNITS, isPasswordError, loadPdf, pdfErrorMessage, pdfjs } from "./pdfjs";
import "../shared/shared.css";
import "./documents.css";

const PAD = 16;
const GAP = 12;
const MIN_ZOOM = 0.1;
const MAX_ZOOM = 6;
const ZOOM_PRESETS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];
const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5, 6];
const MAX_CANVAS_PIXELS = 16_777_216;
const THUMB_W = 116;

type ZoomMode = "width" | "page" | "custom";

interface PageSize {
  /** CSS px at 100% zoom. */
  w: number;
  h: number;
}

interface PageText {
  text: string;
  /** Start offset of each text item (TextLayer div) in `text`. */
  starts: number[];
  content: TextContent;
}

interface Hit {
  page: number;
  start: number;
  end: number;
}

interface LinkArea {
  left: number;
  top: number;
  width: number;
  height: number;
  url?: string;
  dest?: unknown;
  title?: string;
}

/** Per-document caches shared by pages, thumbnails and search. */
class DocCache {
  doc: PDFDocumentProxy;
  private pages = new Map<number, Promise<PDFPageProxy>>();
  private texts = new Map<number, Promise<PageText>>();
  constructor(doc: PDFDocumentProxy) {
    this.doc = doc;
  }
  page(n: number): Promise<PDFPageProxy> {
    let p = this.pages.get(n);
    if (!p) {
      p = this.doc.getPage(n);
      this.pages.set(n, p);
    }
    return p;
  }
  text(n: number): Promise<PageText> {
    let t = this.texts.get(n);
    if (!t) {
      t = this.page(n)
        .then((p) => p.getTextContent())
        .then((content) => {
          let text = "";
          const starts: number[] = [];
          for (const item of content.items) {
            const ti = item as TextItem;
            if (ti.str === undefined) continue;
            starts.push(text.length);
            text += ti.str;
            if (ti.hasEOL) text += "\n";
          }
          return { text, starts, content };
        });
      this.texts.set(n, t);
    }
    return t;
  }
}

function pageSizeOf(page: PDFPageProxy): PageSize {
  const vp = page.getViewport({ scale: CSS_UNITS });
  return { w: vp.width, h: vp.height };
}

async function resolveDest(doc: PDFDocumentProxy, dest: unknown): Promise<{ page: number; top: number | null } | null> {
  try {
    const explicit = typeof dest === "string" ? await doc.getDestination(dest) : dest;
    if (!Array.isArray(explicit) || !explicit.length) return null;
    const ref = explicit[0];
    let index: number | null = null;
    if (ref && typeof ref === "object") index = await doc.getPageIndex(ref as Parameters<PDFDocumentProxy["getPageIndex"]>[0]);
    else if (Number.isInteger(ref)) index = ref as number;
    if (index === null) return null;
    const mode = (explicit[1] as { name?: string } | undefined)?.name;
    let top: number | null = null;
    if (mode === "XYZ") top = typeof explicit[3] === "number" ? explicit[3] : null;
    else if (mode === "FitH" || mode === "FitBH") top = typeof explicit[2] === "number" ? explicit[2] : null;
    else if (mode === "FitR") top = typeof explicit[5] === "number" ? explicit[5] : null;
    return { page: index + 1, top };
  } catch {
    return null;
  }
}

export interface PdfViewProps {
  /** Asset URL of the PDF (changes when the file changes). */
  url: string;
  /** Offered to "Open with default app" on errors. */
  path?: string;
  /** Label for loading/errors. */
  label?: string;
  /** Extra toolbar info. */
  info?: string;
}

/** A point of the document and where it is in the view. */
interface Place {
  page: number;
  frac: number;
  vy: number;
  xfrac: number;
  vx: number;
}

export function PdfView({ url, path, label = "PDF", info }: PdfViewProps) {
  const fs = useFullscreen<HTMLDivElement>();
  const [cache, setCache] = useState<DocCache | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [password, setPassword] = useState<{ reason: number; retry: (pw: string) => void } | null>(null);
  const [sizes, setSizes] = useState<PageSize[]>([]);
  const [zoom, setZoom] = useKeptState<{ mode: ZoomMode; value: number }>(path ?? url, "zoom", { mode: "width", value: 1 });
  const place = useKeptRef<Place | null>(path ?? url, "place", null);
  const [current, setCurrent] = useState(1);
  const [sidebar, setSidebar] = useState(false);
  const [box, setBox] = useState({ w: 0, h: 0 });
  const [win, setWin] = useState({ first: 0, last: 0 });
  const scrollRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const currentRef = useRef(1);
  currentRef.current = current;
  /** Where to put the view after a zoom change or reload, or when the tab comes back. */
  const anchor = useRef(place.current);

  // ---- loading ------------------------------------------------------------
  useEffect(() => {
    let cancelled = false;
    let task: Awaited<ReturnType<typeof loadPdf>> | null = null;
    setLoading(true);
    setPassword(null);
    (async () => {
      try {
        task = await loadPdf(url, undefined, (reason, retry) => {
          if (!cancelled) setPassword({ reason, retry });
        });
        if (cancelled) {
          void task.destroy();
          return;
        }
        const doc = await task.promise;
        if (cancelled) return;
        const first = await doc.getPage(1);
        if (cancelled) return;
        const s0 = pageSizeOf(first);
        // Keep the reading position across reloads.
        setCache((prev) => {
          if (prev) {
            const el = scrollRef.current;
            anchor.current = { page: currentRef.current, frac: 0, vy: 0, xfrac: 0.5, vx: (el?.clientWidth ?? 0) / 2 };
            const tops = topsRef.current;
            const sc = scaleRef.current;
            const prevSizes = sizesRef.current;
            const p = currentRef.current - 1;
            if (el && tops[p] !== undefined && prevSizes[p]) {
              anchor.current.frac = (el.scrollTop - tops[p]) / (prevSizes[p].h * sc);
            }
            void prev.doc.loadingTask.destroy();
          }
          return new DocCache(doc);
        });
        setSizes((prev) => (prev.length === doc.numPages ? prev : Array.from({ length: doc.numPages }, () => s0)));
        setCurrent((c) => Math.min(c, doc.numPages));
        setError(null);
        setPassword(null);
        setLoading(false);
      } catch (err) {
        if (cancelled) return;
        setLoading(false);
        if (!isPasswordError(err)) setError(pdfErrorMessage(err));
      }
    })();
    return () => {
      cancelled = true;
      if (task) void task.destroy();
    };
  }, [url]);

  // Destroy the document on unmount.
  const cacheRef = useRef(cache);
  cacheRef.current = cache;
  useEffect(() => () => void cacheRef.current?.doc.loadingTask.destroy(), []);

  // ---- geometry -------------------------------------------------------------
  const maxW = useMemo(() => sizes.reduce((m, s) => Math.max(m, s.w), 0) || 612 * CSS_UNITS, [sizes]);
  const maxWRef = useRef(maxW);
  maxWRef.current = maxW;
  const maxH = useMemo(() => sizes.reduce((m, s) => Math.max(m, s.h), 0) || 792 * CSS_UNITS, [sizes]);
  const fitWidth = box.w > 0 ? (box.w - PAD * 2) / maxW : 1;
  const fitPage = box.h > 0 ? Math.min(fitWidth, (box.h - PAD * 2) / maxH) : fitWidth;
  const scale = clamp(zoom.mode === "width" ? fitWidth : zoom.mode === "page" ? fitPage : zoom.value, MIN_ZOOM, MAX_ZOOM);

  const tops = useMemo(() => {
    const out: number[] = [];
    let y = PAD;
    for (const s of sizes) {
      out.push(y);
      y += s.h * scale + GAP;
    }
    out.push(y - GAP + PAD); // total height
    return out;
  }, [sizes, scale]);

  const topsRef = useRef(tops);
  topsRef.current = tops;
  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  const sizesRef = useRef(sizes);
  sizesRef.current = sizes;

  const pageAt = useCallback((y: number) => {
    const t = topsRef.current;
    let lo = 0;
    let hi = t.length - 2;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (t[mid] <= y) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }, []);

  const updateWindow = useCallback(() => {
    const el = scrollRef.current;
    const n = sizesRef.current.length;
    if (!el || !n) return;
    const top = el.scrollTop;
    const h = el.clientHeight;
    const first = pageAt(Math.max(0, top - h * 0.75));
    const last = pageAt(top + h * 1.75);
    setWin((w) => (w.first === first && w.last === last ? w : { first, last }));
    const atEnd = top + h >= el.scrollHeight - 2;
    const cur = atEnd ? n : pageAt(top + h * 0.3) + 1;
    if (cur !== currentRef.current) setCurrent(cur);
    const p = pageAt(top);
    place.current = { page: p + 1, frac: (top - topsRef.current[p]) / (sizesRef.current[p].h * scaleRef.current), vy: 0, xfrac: 0.5, vx: el.clientWidth / 2 };
  }, [pageAt, place]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let raf = 0;
    const onScroll = () => {
      if (!raf)
        raf = requestAnimationFrame(() => {
          raf = 0;
          updateWindow();
        });
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      el.removeEventListener("scroll", onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [updateWindow, cache]);

  // Apply a pending anchor after a zoom, resize or reload, also when the layout
  // stayed the same: an old anchor would make the next zoom jump back to it.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const a = anchor.current;
    if (el && a && tops[a.page - 1] !== undefined && sizes[a.page - 1]) {
      anchor.current = null;
      const s = sizes[a.page - 1];
      el.scrollTop = tops[a.page - 1] + a.frac * s.h * scale - a.vy;
      const contentW = Math.max(box.w, maxW * scale + PAD * 2);
      el.scrollLeft = a.xfrac * contentW - a.vx;
    }
    updateWindow();
  }, [tops, scale, sizes, box, zoom, cache, maxW, updateWindow]);

  /** Records the point under (vx, vy) in the viewport so it stays put after zooming. */
  const captureAnchor = useCallback(
    (vx?: number, vy?: number) => {
      const el = scrollRef.current;
      if (!el || anchor.current) return;
      const x = vx ?? el.clientWidth / 2;
      const y = vy ?? 0;
      const docY = el.scrollTop + y;
      const p = pageAt(docY);
      const s = sizesRef.current[p];
      if (!s) return;
      const frac = (docY - topsRef.current[p]) / (s.h * scaleRef.current);
      const contentW = Math.max(el.clientWidth, maxWRef.current * scaleRef.current + PAD * 2);
      anchor.current = { page: p + 1, frac, vy: y, xfrac: (el.scrollLeft + x) / contentW, vx: x };
    },
    [pageAt],
  );

  // Track the viewport size; in fit modes keep the reading position on resize.
  const zoomModeRef = useRef(zoom.mode);
  zoomModeRef.current = zoom.mode;
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let last = { w: el.clientWidth, h: el.clientHeight };
    const ro = new ResizeObserver(() => {
      const next = { w: el.clientWidth, h: el.clientHeight };
      if (next.w === last.w && next.h === last.h) return;
      if (zoomModeRef.current !== "custom") captureAnchor();
      last = next;
      setBox(next);
    });
    ro.observe(el);
    setBox(last);
    return () => ro.disconnect();
  }, [cache !== null, captureAnchor]); // eslint-disable-line react-hooks/exhaustive-deps

  // Real page sizes, fetched in the background (placeholders use page 1's size).
  useEffect(() => {
    if (!cache) return;
    let cancelled = false;
    (async () => {
      const n = cache.doc.numPages;
      const out: PageSize[] = [];
      for (let i = 1; i <= n; i++) {
        out.push(pageSizeOf(await cache.page(i)));
        if (cancelled) return;
        if (i % 50 === 0 || i === n) {
          const snapshot = out.slice();
          const prev = sizesRef.current;
          if (snapshot.every((sz, k) => prev[k] && prev[k].w === sz.w && prev[k].h === sz.h)) continue;
          captureAnchor();
          setSizes((cur) => {
            const next = cur.slice();
            snapshot.forEach((sz, k) => (next[k] = sz));
            return next;
          });
        }
      }
    })().catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [cache, captureAnchor]);

  const applyZoom = useCallback(
    (next: { mode: ZoomMode; value: number }, vx?: number, vy?: number) => {
      captureAnchor(vx, vy);
      setZoom(next);
    },
    [captureAnchor, setZoom],
  );

  const zoomBy = (dir: 1 | -1) => {
    const s = scaleRef.current;
    const nextStep = dir > 0 ? ZOOM_STEPS.find((z) => z > s + 0.001) : [...ZOOM_STEPS].reverse().find((z) => z < s - 0.001);
    applyZoom({ mode: "custom", value: nextStep ?? (dir > 0 ? MAX_ZOOM : MIN_ZOOM) });
  };

  // ⌘/ctrl-wheel and pinch zoom at the cursor.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const zoomAt = (factor: number, clientX: number, clientY: number) => {
      const r = el.getBoundingClientRect();
      applyZoom({ mode: "custom", value: clamp(scaleRef.current * factor, MIN_ZOOM, MAX_ZOOM) }, clientX - r.left, clientY - r.top);
    };
    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      const d = clamp(e.deltaY * (e.deltaMode === 1 ? 16 : 1), -60, 60);
      zoomAt(Math.exp(-d * 0.01), e.clientX, e.clientY);
    };
    let base = 1;
    const onGestureStart = (e: Event) => {
      e.preventDefault();
      base = scaleRef.current;
    };
    const onGestureChange = (e: Event) => {
      e.preventDefault();
      const g = e as Event & { scale: number; clientX: number; clientY: number };
      const r = el.getBoundingClientRect();
      applyZoom({ mode: "custom", value: clamp(base * g.scale, MIN_ZOOM, MAX_ZOOM) }, g.clientX - r.left, g.clientY - r.top);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    el.addEventListener("gesturestart", onGestureStart);
    el.addEventListener("gesturechange", onGestureChange);
    return () => {
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("gesturestart", onGestureStart);
      el.removeEventListener("gesturechange", onGestureChange);
    };
  }, [applyZoom, cache]);

  // ---- navigation -----------------------------------------------------------
  const numPages = sizes.length;

  const goToPage = useCallback(
    (n: number, offsetY = 0) => {
      const el = scrollRef.current;
      const p = clamp(Math.round(n), 1, numPages || 1);
      if (!el || topsRef.current[p - 1] === undefined) return;
      el.scrollTop = topsRef.current[p - 1] - PAD / 2 + offsetY;
      setCurrent(p);
    },
    [numPages],
  );

  const navigateDest = useCallback(
    async (dest: unknown) => {
      if (!cache) return;
      const r = await resolveDest(cache.doc, dest);
      if (!r) return;
      const s = sizesRef.current[r.page - 1];
      const offset = r.top !== null && s ? Math.max(0, s.h - r.top * CSS_UNITS) * scaleRef.current : 0;
      goToPage(r.page, offset);
    },
    [cache, goToPage],
  );

  const [pageInput, setPageInput] = useState("1");
  useEffect(() => setPageInput(String(current)), [current]);

  // ---- search ---------------------------------------------------------------
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const [hits, setHits] = useState<Hit[]>([]);
  const [searching, setSearching] = useState(false);
  const [hitIndex, setHitIndex] = useState(-1);
  const [focusToken, setFocusToken] = useState(0);

  useEffect(() => {
    const t = window.setTimeout(() => setDebounced(query), query ? 300 : 0);
    return () => window.clearTimeout(t);
  }, [query]);

  useEffect(() => {
    setHits([]);
    setHitIndex(-1);
    let re: RegExp | null = null;
    try {
      re = queryRegExp(debounced);
    } catch {
      re = null;
    }
    if (!cache || !re) {
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const startPage = currentRef.current;
    (async () => {
      const found: Hit[] = [];
      let picked = false;
      let lastFlush = performance.now();
      const n = cache.doc.numPages;
      for (let p = 1; p <= n; p++) {
        const { text } = await cache.text(p);
        if (cancelled) return;
        re.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = re.exec(text))) {
          if (!m[0].length) {
            re.lastIndex++;
            continue;
          }
          found.push({ page: p, start: m.index, end: m.index + m[0].length });
        }
        const now = performance.now();
        if (now - lastFlush > 120 || p === n) {
          lastFlush = now;
          setHits(found.slice());
          if (!picked) {
            const i = found.findIndex((h) => h.page >= startPage);
            if (i >= 0 || p === n) {
              if (found.length) {
                picked = true;
                setHitIndex(i >= 0 ? i : 0);
                setFocusToken((t) => t + 1);
              }
            }
          }
        }
      }
      if (!cancelled) setSearching(false);
    })().catch(() => !cancelled && setSearching(false));
    return () => {
      cancelled = true;
    };
  }, [cache, debounced]);

  const activeHit = hitIndex >= 0 ? hits[hitIndex] : undefined;

  // Bring the page of the active hit into view (the page then centers the hit).
  useEffect(() => {
    if (!activeHit) return;
    const el = scrollRef.current;
    const t = topsRef.current;
    const s = sizesRef.current[activeHit.page - 1];
    if (!el || t[activeHit.page - 1] === undefined || !s) return;
    const top = t[activeHit.page - 1];
    const bottom = top + s.h * scaleRef.current;
    if (bottom < el.scrollTop || top > el.scrollTop + el.clientHeight) el.scrollTop = top - PAD / 2;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusToken]);

  const hitsByPage = useMemo(() => {
    const m = new Map<number, Hit[]>();
    for (const h of hits) {
      const list = m.get(h.page);
      if (list) list.push(h);
      else m.set(h.page, [h]);
    }
    return m;
  }, [hits]);

  const stepHit = (dir: 1 | -1) => {
    if (!hits.length) return;
    setHitIndex((i) => (i < 0 ? 0 : (i + dir + hits.length) % hits.length));
    setFocusToken((t) => t + 1);
  };

  const scrollToRect = useCallback((rect: DOMRect) => {
    const el = scrollRef.current;
    if (!el) return;
    const c = el.getBoundingClientRect();
    if (rect.top < c.top + 40 || rect.bottom > c.bottom - 40) el.scrollTop += rect.top - c.top - c.height / 2 + rect.height / 2;
    if (rect.left < c.left || rect.right > c.right) el.scrollLeft += rect.left - c.left - c.width / 2 + rect.width / 2;
  }, []);

  // ---- keyboard ---------------------------------------------------------------
  const onKeyDown = (e: KeyboardEvent) => {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === "f") {
      e.preventDefault();
      searchRef.current?.focus();
      searchRef.current?.select();
      return;
    }
    if (mod && (e.key === "=" || e.key === "+")) {
      e.preventDefault();
      zoomBy(1);
      return;
    }
    if (mod && e.key === "-") {
      e.preventDefault();
      zoomBy(-1);
      return;
    }
    if (mod && e.key === "0") {
      e.preventDefault();
      applyZoom({ mode: "width", value: 1 });
      return;
    }
    if (mod && e.key.toLowerCase() === "g") {
      e.preventDefault();
      stepHit(e.shiftKey ? -1 : 1);
      return;
    }
    if (isTypingTarget(e.target) || mod || e.altKey) return;
    const el = scrollRef.current;
    const noHScroll = !el || el.scrollWidth <= el.clientWidth;
    if ((e.key === "ArrowRight" && noHScroll) || e.key === "n" || e.key === "j") goToPage(current + 1);
    else if ((e.key === "ArrowLeft" && noHScroll) || e.key === "p" || e.key === "k") goToPage(current - 1);
    else if (e.key === "Home") goToPage(1);
    else if (e.key === "End") goToPage(numPages);
    else return;
    e.preventDefault();
  };

  // ---- render -------------------------------------------------------------------
  if (password && !cache) {
    return <PasswordPrompt reason={password.reason} onSubmit={(pw) => password.retry(pw)} />;
  }
  if (error && !cache) return <ErrorState title={`Could not open this ${label}`} detail={error} path={path} />;
  if (!cache) return <LoadingState label={`Opening ${label}…`} />;

  const pct = `${Math.round(scale * 100)}%`;
  const zoomSelectValue = zoom.mode !== "custom" ? zoom.mode : ZOOM_PRESETS.includes(zoom.value) ? String(zoom.value) : "custom";
  const contentW = Math.max(maxW * scale + PAD * 2, 0);

  return (
    <div ref={fs.ref} className={`pv-root pdfv ${fs.className}`} onKeyDown={onKeyDown}>
      <PreviewToolbar info={info ?? `${numPages.toLocaleString()} ${numPages === 1 ? "page" : "pages"}`}>
        <ToolbarButton title={sidebar ? "Hide thumbnails" : "Show thumbnails"} onClick={() => setSidebar((s) => !s)} active={sidebar}>
          <PanelLeft size={14} />
        </ToolbarButton>
        <ToolbarSeparator />
        <ToolbarButton title="Previous page (←)" onClick={() => goToPage(current - 1)} disabled={current <= 1}>
          <ChevronLeft size={14} />
        </ToolbarButton>
        <form
          className="row"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            const n = Number(pageInput);
            if (Number.isFinite(n)) goToPage(n);
            else setPageInput(String(current));
          }}
        >
          <input
            className="pv-num-input"
            value={pageInput}
            aria-label="Page number"
            inputMode="numeric"
            onChange={(e) => setPageInput(e.target.value.replace(/[^\d]/g, ""))}
            onFocus={(e) => e.target.select()}
            onBlur={() => setPageInput(String(current))}
          />
          <span className="pv-num-suffix">/ {numPages.toLocaleString()}</span>
        </form>
        <ToolbarButton title="Next page (→)" onClick={() => goToPage(current + 1)} disabled={current >= numPages}>
          <ChevronRight size={14} />
        </ToolbarButton>
        <ToolbarSeparator />
        <ToolbarButton title="Zoom out (⌘−)" onClick={() => zoomBy(-1)} disabled={scale <= MIN_ZOOM + 1e-6}>
          <ZoomOut size={14} />
        </ToolbarButton>
        <select
          className="pv-select pdfv-zoom"
          value={zoomSelectValue}
          aria-label="Zoom"
          title="Zoom"
          onChange={(e) => {
            const v = e.target.value;
            if (v === "width" || v === "page") applyZoom({ mode: v, value: scale });
            else if (v !== "custom") applyZoom({ mode: "custom", value: Number(v) });
          }}
        >
          <option value="width">{zoom.mode === "width" ? `Fit width (${pct})` : "Fit width"}</option>
          <option value="page">{zoom.mode === "page" ? `Fit page (${pct})` : "Fit page"}</option>
          {zoomSelectValue === "custom" && <option value="custom">{pct}</option>}
          {ZOOM_PRESETS.map((z) => (
            <option key={z} value={String(z)}>
              {Math.round(z * 100)}%
            </option>
          ))}
        </select>
        <ToolbarButton title="Zoom in (⌘+)" onClick={() => zoomBy(1)} disabled={scale >= MAX_ZOOM - 1e-6}>
          <ZoomIn size={14} />
        </ToolbarButton>
        <ToolbarSeparator />
        <SearchBox
          ref={searchRef}
          value={query}
          onChange={setQuery}
          onNext={() => stepHit(1)}
          onPrev={() => stepHit(-1)}
          total={query.trim() && query === debounced ? hits.length : undefined}
          current={hitIndex}
          busy={searching || (query !== debounced && !!query.trim())}
          placeholder="Find in document"
          width={190}
        />
        <ToolbarSeparator />
        <ToolbarButton title={fs.isFullscreen ? "Exit fullscreen (Esc)" : "Fullscreen"} onClick={fs.toggle} active={fs.isFullscreen}>
          {fs.isFullscreen ? <Minimize size={14} /> : <Maximize size={14} />}
        </ToolbarButton>
      </PreviewToolbar>
      <div className="pv-body">
        <ReloadBar active={loading} />
        {sidebar && <Thumbnails cache={cache} sizes={sizes} current={current} onSelect={(n) => goToPage(n)} />}
        <div ref={scrollRef} className="pdfv-scroll" tabIndex={0}>
          <div className="pdfv-pages" style={{ height: tops[tops.length - 1], width: contentW }}>
            {sizes.map((s, i) => {
              const n = i + 1;
              const inWindow = i >= win.first && i <= win.last;
              return (
                <div
                  key={n}
                  className="pdfv-slot"
                  style={{ top: tops[i], width: s.w * scale, height: s.h * scale, marginLeft: -(s.w * scale) / 2 }}
                  data-page={n}
                >
                  {inWindow ? (
                    <PdfPage
                      cache={cache}
                      pageNumber={n}
                      scale={scale}
                      hits={hitsByPage.get(n)}
                      activeHit={activeHit && activeHit.page === n ? activeHit : undefined}
                      focusToken={activeHit && activeHit.page === n ? focusToken : 0}
                      onScrollToRect={scrollToRect}
                      onNavigate={navigateDest}
                    />
                  ) : (
                    <span className="pdfv-placeholder">{n}</span>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// A single page: canvas + text layer + link layer, rendered while near view.
// ---------------------------------------------------------------------------

interface PdfPageProps {
  cache: DocCache;
  pageNumber: number;
  scale: number;
  hits?: Hit[];
  activeHit?: Hit;
  focusToken: number;
  onScrollToRect: (rect: DOMRect) => void;
  onNavigate: (dest: unknown) => void;
}

const PdfPage = memo(function PdfPage({ cache, pageNumber, scale, hits, activeHit, focusToken, onScrollToRect, onNavigate }: PdfPageProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const canvasHostRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLDivElement>(null);
  const [textReady, setTextReady] = useState(0);
  const [links, setLinks] = useState<LinkArea[]>([]);
  const [rendered, setRendered] = useState(false);
  const textInfo = useRef<{ divs: HTMLElement[]; strs: string[]; starts: number[] } | null>(null);
  const consumedFocus = useRef(0);

  // Canvas + text layer (re-rendered when the zoom changes, after a short pause).
  useEffect(() => {
    let cancelled = false;
    let task: RenderTask | null = null;
    let textLayer: InstanceType<typeof pdfjs.TextLayer> | null = null;
    const timer = window.setTimeout(async () => {
      try {
        const page = await cache.page(pageNumber);
        if (cancelled) return;
        const viewport = page.getViewport({ scale: scale * CSS_UNITS });
        const dpr = window.devicePixelRatio || 1;
        const outputScale = Math.min(dpr, Math.sqrt(MAX_CANVAS_PIXELS / (viewport.width * viewport.height)));
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.floor(viewport.width * outputScale));
        canvas.height = Math.max(1, Math.floor(viewport.height * outputScale));
        canvas.className = "pdfv-canvas";
        task = page.render({
          canvas,
          viewport,
          transform: outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : undefined,
        });
        await task.promise;
        if (cancelled) return;
        const host = canvasHostRef.current;
        if (host) {
          for (const old of Array.from(host.querySelectorAll("canvas"))) {
            old.width = 0;
            old.height = 0;
          }
          host.replaceChildren(canvas);
        }
        setRendered(true);

        // Text layer.
        const { content, starts } = await cache.text(pageNumber);
        if (cancelled || !textRef.current) return;
        const container = textRef.current;
        container.replaceChildren();
        textLayer = new pdfjs.TextLayer({ textContentSource: content, container, viewport });
        await textLayer.render();
        if (cancelled) return;
        textInfo.current = { divs: textLayer.textDivs, strs: textLayer.textContentItemsStr, starts };
        setTextReady((r) => r + 1);
      } catch (err) {
        if (!cancelled && !(err && typeof err === "object" && (err as { name?: string }).name === "RenderingCancelledException")) {
          // Leave the placeholder; a later zoom or scroll retries.
        }
      }
    }, rendered ? 90 : 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      task?.cancel();
      textLayer?.cancel();
    };
    // `rendered` only selects the debounce delay.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cache, pageNumber, scale]);

  // Release canvas memory when the page leaves the render window.
  useEffect(
    () => () => {
      const host = canvasHostRef.current;
      if (host) for (const c of Array.from(host.querySelectorAll("canvas"))) {
        c.width = 0;
        c.height = 0;
      }
    },
    [],
  );

  // Links (scale independent: positioned in percent).
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const page = await cache.page(pageNumber);
      const annots = await page.getAnnotations({ intent: "display" });
      if (cancelled) return;
      const vp = page.getViewport({ scale: 1 });
      const out: LinkArea[] = [];
      for (const a of annots as Array<{ subtype?: string; rect?: number[]; url?: string; dest?: unknown; title?: string }>) {
        if (a.subtype !== "Link" || !a.rect || (!a.url && !a.dest)) continue;
        const [x1, y1] = vp.convertToViewportPoint(a.rect[0], a.rect[1]) as number[];
        const [x2, y2] = vp.convertToViewportPoint(a.rect[2], a.rect[3]) as number[];
        const left = Math.min(x1, x2);
        const top = Math.min(y1, y2);
        out.push({
          left: (left / vp.width) * 100,
          top: (top / vp.height) * 100,
          width: (Math.abs(x2 - x1) / vp.width) * 100,
          height: (Math.abs(y2 - y1) / vp.height) * 100,
          url: a.url,
          dest: a.dest,
          title: a.url ?? undefined,
        });
      }
      setLinks(out);
    })().catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [cache, pageNumber]);

  // Search highlights inside the text layer.
  useEffect(() => {
    const info = textInfo.current;
    if (!info) return;
    const { divs, strs, starts } = info;
    // Restore any previously highlighted divs.
    for (let i = 0; i < divs.length; i++) {
      const d = divs[i];
      if (d.dataset.hl) {
        d.textContent = strs[i];
        delete d.dataset.hl;
      }
    }
    if (!hits?.length) return;
    let selectedEl: HTMLElement | null = null;
    // Group match ranges per div.
    const perDiv = new Map<number, { s: number; e: number; selected: boolean }[]>();
    for (const h of hits) {
      const selected = !!activeHit && h.start === activeHit.start && h.end === activeHit.end;
      // First div whose range may intersect.
      let lo = 0;
      let hi = starts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid] <= h.start) lo = mid;
        else hi = mid - 1;
      }
      for (let i = lo; i < starts.length && starts[i] < h.end; i++) {
        const s = Math.max(h.start, starts[i]) - starts[i];
        const e = Math.min(h.end, starts[i] + strs[i].length) - starts[i];
        if (e <= s) continue;
        const list = perDiv.get(i) ?? [];
        list.push({ s, e, selected });
        perDiv.set(i, list);
      }
    }
    for (const [i, ranges] of perDiv) {
      const d = divs[i];
      const str = strs[i];
      if (!d) continue;
      ranges.sort((a, b) => a.s - b.s);
      const frag = document.createDocumentFragment();
      let pos = 0;
      for (const r of ranges) {
        if (r.s < pos) continue;
        if (r.s > pos) frag.append(str.slice(pos, r.s));
        const span = document.createElement("span");
        span.className = `highlight${r.selected ? " selected" : ""}`;
        span.textContent = str.slice(r.s, r.e);
        frag.append(span);
        if (r.selected && !selectedEl) selectedEl = span;
        pos = r.e;
      }
      if (pos < str.length) frag.append(str.slice(pos));
      d.replaceChildren(frag);
      d.dataset.hl = "1";
    }
    if (selectedEl && focusToken && focusToken !== consumedFocus.current) {
      consumedFocus.current = focusToken;
      const el: HTMLElement = selectedEl;
      requestAnimationFrame(() => onScrollToRect(el.getBoundingClientRect()));
    }
  }, [hits, activeHit, textReady, focusToken, onScrollToRect]);

  const s = scale * CSS_UNITS;
  return (
    <div
      ref={hostRef}
      className="pdfv-page"
      style={{ ["--scale-factor" as string]: s, ["--total-scale-factor" as string]: s, ["--scale-round-x" as string]: "1px", ["--scale-round-y" as string]: "1px" }}
    >
      <div ref={canvasHostRef} className="pdfv-canvas-host" />
      {!rendered && <span className="pdfv-placeholder">{pageNumber}</span>}
      <div ref={textRef} className="textLayer" />
      {links.length > 0 && (
        <div className="pdfv-links">
          {links.map((l, i) => (
            <a
              key={i}
              role="link"
              tabIndex={-1}
              title={l.url ?? "Go to destination"}
              style={{ left: `${l.left}%`, top: `${l.top}%`, width: `${l.width}%`, height: `${l.height}%` }}
              onClick={(e) => {
                e.preventDefault();
                if (l.url) openExternal(l.url);
                else if (l.dest) onNavigate(l.dest);
              }}
            />
          ))}
        </div>
      )}
    </div>
  );
});

// ---------------------------------------------------------------------------
// Thumbnails sidebar (rendered lazily as they scroll into view).
// ---------------------------------------------------------------------------

function Thumbnails({ cache, sizes, current, onSelect }: { cache: DocCache; sizes: PageSize[]; current: number; onSelect: (n: number) => void }) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState<Set<number>>(() => new Set());
  const observer = useRef<IntersectionObserver | null>(null);
  const pending = useRef<HTMLElement[]>([]);

  useEffect(() => {
    const io = new IntersectionObserver(
      (entries) => {
        setVisible((prev) => {
          let next: Set<number> | null = null;
          for (const e of entries) {
            const n = Number((e.target as HTMLElement).dataset.page);
            if (e.isIntersecting && !prev.has(n)) (next ??= new Set(prev)).add(n);
          }
          return next ?? prev;
        });
      },
      { root: rootRef.current, rootMargin: "400px 0px" },
    );
    observer.current = io;
    for (const el of pending.current) io.observe(el);
    pending.current = [];
    return () => io.disconnect();
  }, []);

  // Stable ref callback: observe each thumbnail once when it mounts.
  const register = useCallback((el: HTMLElement | null) => {
    if (!el) return;
    if (observer.current) observer.current.observe(el);
    else pending.current.push(el);
  }, []);

  // Keep the current page's thumbnail in view.
  useEffect(() => {
    const root = rootRef.current;
    const el = root?.querySelector<HTMLElement>(`[data-page="${current}"]`);
    if (!root || !el) return;
    const top = el.offsetTop;
    if (top < root.scrollTop || top + el.offsetHeight > root.scrollTop + root.clientHeight) {
      root.scrollTop = top - root.clientHeight / 2 + el.offsetHeight / 2;
    }
  }, [current]);

  return (
    <div ref={rootRef} className="pdfv-thumbs" role="listbox" aria-label="Pages">
      {sizes.map((s, i) => {
        const n = i + 1;
        const h = Math.round((s.h / s.w) * THUMB_W);
        return (
          <button
            key={n}
            ref={register}
            data-page={n}
            className={`pdfv-thumb${n === current ? " on" : ""}`}
            onClick={() => onSelect(n)}
            role="option"
            aria-selected={n === current}
            title={`Page ${n}`}
          >
            <span className="pdfv-thumb-img" style={{ width: THUMB_W, height: h }}>
              {visible.has(n) && <ThumbImage cache={cache} page={n} />}
            </span>
            <span className="pdfv-thumb-label">{n}</span>
          </button>
        );
      })}
    </div>
  );
}

const ThumbImage = memo(function ThumbImage({ cache, page }: { cache: DocCache; page: number }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    let made: string | null = null;
    let task: RenderTask | null = null;
    (async () => {
      const p = await cache.page(page);
      if (cancelled) return;
      const base = p.getViewport({ scale: 1 });
      const viewport = p.getViewport({ scale: (THUMB_W / base.width) * Math.min(2, window.devicePixelRatio || 1) });
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.floor(viewport.width));
      canvas.height = Math.max(1, Math.floor(viewport.height));
      task = p.render({ canvas, viewport });
      await task.promise;
      if (cancelled) return;
      const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/png"));
      canvas.width = 0;
      canvas.height = 0;
      if (cancelled || !blob) return;
      made = URL.createObjectURL(blob);
      setSrc(made);
    })().catch(() => undefined);
    return () => {
      cancelled = true;
      task?.cancel();
      if (made) URL.revokeObjectURL(made);
    };
  }, [cache, page]);
  return src ? <img src={src} alt="" draggable={false} /> : null;
});

// ---------------------------------------------------------------------------

function PasswordPrompt({ reason, onSubmit }: { reason: number; onSubmit: (pw: string) => void }) {
  const [value, setValue] = useState("");
  return (
    <div className="pv-state">
      <Lock size={22} className="pv-state-icon" />
      <form
        className="pdfv-password"
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit(value);
        }}
      >
        <div className="pv-message-title">This PDF is password-protected</div>
        {reason === 2 && <div className="err small">Incorrect password. Try again.</div>}
        <div className="row gap">
          <input className="text-input small" type="password" autoFocus value={value} placeholder="Password" onChange={(e) => setValue(e.target.value)} />
          <button className="btn primary small" type="submit" disabled={!value}>
            Open
          </button>
        </div>
      </form>
    </div>
  );
}
