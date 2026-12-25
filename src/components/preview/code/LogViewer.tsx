// Log viewer built for very large files: shows the last ~2 MB immediately,
// loads earlier chunks on demand, renders only the lines in view, highlights
// severities and tracebacks, filters by level, searches, and follows the file
// as it grows (re-reading from the previous end offset on each change).
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ArrowDownToLine, ChevronsUp, LoaderCircle } from "lucide-react";
import { PreviewToolbar } from "../PreviewToolbar";
import type { PreviewProps } from "../types";
import { errorMessage, ipc } from "../../../lib/ipc";
import { SearchBox } from "../shared/SearchBox";
import { useKeptState } from "../shared/useKept";
import { ErrorState, LoadingState } from "../shared/ViewerStates";
import { formatBytes, queryRegExp } from "../shared/util";
import "./code.css";

const CHUNK = 2 * 1024 * 1024;
const IPC_MAX = 8 * 1024 * 1024;
/** Appends larger than this reload the tail instead. */
const MAX_APPEND = 32 * 1024 * 1024;
/** Keeps the scroll height within what WebKit can lay out. */
const MAX_LINES = 1_500_000;
const ROW_H = 18;
const MAX_RENDER_CHARS = 4000;
const MAX_MATCHES = 50_000;

// Level codes (low 3 bits) + traceback flag.
const L_TRACE = 1;
const L_DEBUG = 2;
const L_INFO = 3;
const L_WARN = 4;
const L_ERROR = 5;
const TB = 8;
const LEVEL_CLASS = ["", "l-trace", "l-debug", "l-info", "l-warn", "l-error"];
const LEVEL_NAME = ["", "trace", "debug", "info", "warn", "error"];

const WORDS: Record<string, number> = {
  FATAL: L_ERROR,
  CRITICAL: L_ERROR,
  CRIT: L_ERROR,
  EMERG: L_ERROR,
  EMERGENCY: L_ERROR,
  ALERT: L_ERROR,
  PANIC: L_ERROR,
  SEVERE: L_ERROR,
  ERROR: L_ERROR,
  ERR: L_ERROR,
  EXCEPTION: L_ERROR,
  WARNING: L_WARN,
  WARN: L_WARN,
  INFO: L_INFO,
  NOTICE: L_INFO,
  DEBUG: L_DEBUG,
  DBG: L_DEBUG,
  TRACE: L_TRACE,
  VERBOSE: L_TRACE,
  FINE: L_DEBUG,
  FINER: L_TRACE,
  FINEST: L_TRACE,
};

const UPPER_RE = /\b(FATAL|CRITICAL|CRIT|EMERG(?:ENCY)?|ALERT|PANIC|SEVERE|ERROR|ERR|EXCEPTION|WARNING|WARN|INFO|NOTICE|DEBUG|DBG|TRACE|VERBOSE|FINEST|FINER|FINE)\b/;
const LOWER_RE =
  /(?:\b(?:level|lvl|severity)["']?\s*[:=]\s*["']?(fatal|critical|error|err|warning|warn|info|notice|debug|trace|verbose)\b)|\[(fatal|critical|error|err|warning|warn|info|notice|debug|trace)\]/i;
const PINO_RE = /"level"\s*:\s*([1-6]0)\b/;
const TB_START = /^(Traceback \(most recent call last\)|Exception in thread |Caused by: |panic: |goroutine \d+ \[|Unhandled exception|Uncaught )/;
const TB_FRAME = /^\s+(at\s+\S|File ".*", line \d+|\.\.\. \d+ more|\S+\.(?:py|js|ts|go|rs|java|rb):\d+)/;
const TB_END = /^[\w.]*(?:Error|Exception|Exit|Interrupt|Warning)\b(?::|$)/;
const TS_RE = /^\[?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?\]?|^\[?\d{2}:\d{2}:\d{2}(?:[.,]\d+)?\]?|^[A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2}/;

function ownLevel(line: string): { level: number; index: number; length: number } | null {
  const head = line.length > 240 ? line.slice(0, 240) : line;
  let m = UPPER_RE.exec(head);
  if (m) return { level: WORDS[m[1]] ?? 0, index: m.index, length: m[1].length };
  m = LOWER_RE.exec(head);
  if (m) {
    const word = (m[1] ?? m[2]).toUpperCase();
    const at = m.index + m[0].toLowerCase().lastIndexOf(word.toLowerCase());
    return { level: WORDS[word] ?? 0, index: at, length: word.length };
  }
  m = PINO_RE.exec(head);
  if (m) {
    const n = Number(m[1]);
    const level = n >= 50 ? L_ERROR : n >= 40 ? L_WARN : n >= 30 ? L_INFO : n >= 20 ? L_DEBUG : L_TRACE;
    return { level, index: m.index, length: m[0].length };
  }
  return null;
}

interface ClassState {
  level: number;
  inTb: boolean;
}

function classify(lines: string[], from: number, codes: Uint8Array, state: ClassState): ClassState {
  let { level: prev, inTb } = state;
  for (let i = from; i < lines.length; i++) {
    const line = lines[i];
    const own = ownLevel(line);
    let code = 0;
    if (TB_START.test(line)) {
      code = Math.max(own?.level ?? 0, L_ERROR) | TB;
      inTb = true;
    } else if (TB_FRAME.test(line)) {
      code = (inTb ? L_ERROR : prev || L_ERROR) | TB;
      inTb = true;
    } else if (inTb && TB_END.test(line)) {
      code = L_ERROR | TB;
      inTb = false;
    } else if (inTb && /^\s/.test(line) && line.trim()) {
      code = L_ERROR | TB;
    } else if (own) {
      code = own.level;
      inTb = false;
    } else if (/^\s/.test(line) && line.trim() && prev) {
      code = prev; // indented continuation of a multi-line entry
    } else {
      inTb = false;
    }
    codes[i] = code;
    prev = code & 7;
  }
  return { level: prev, inTb };
}

interface LogData {
  lines: string[];
  codes: Uint8Array;
  /** Byte offset of lines[0]. */
  start: number;
  /** Byte offset just past the consumed data. */
  end: number;
  /** Last line has no trailing newline yet. */
  partial: boolean;
  /** lines[0] begins in the middle of a (very long) line. */
  headCut: boolean;
  firstLineNo: number | null;
  prepended: number;
  maxLen: number;
  tail: ClassState;
  decoder: TextDecoder;
  limitReached: boolean;
}

function splitLines(text: string): string[] {
  const parts = text.split("\n");
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (p.endsWith("\r")) parts[i] = p.slice(0, -1);
  }
  return parts;
}

function growCodes(codes: Uint8Array, size: number): Uint8Array {
  if (codes.length >= size) return codes;
  const next = new Uint8Array(Math.max(size, Math.ceil(codes.length * 1.5)));
  next.set(codes);
  return next;
}

async function readRange(path: string, offset: number, length: number): Promise<Uint8Array> {
  const out = new Uint8Array(length);
  let got = 0;
  while (got < length) {
    const buf = await ipc.readFileRange(path, offset + got, Math.min(IPC_MAX, length - got));
    const bytes = new Uint8Array(buf);
    if (bytes.length === 0) break;
    out.set(bytes, got);
    got += bytes.length;
  }
  return got === length ? out : out.subarray(0, got);
}

function maxLength(lines: string[], from: number, current: number): number {
  let m = current;
  for (let i = from; i < lines.length; i++) if (lines[i].length > m) m = lines[i].length;
  return Math.min(m, MAX_RENDER_CHARS + 30);
}

type Filter = 0 | typeof L_DEBUG | typeof L_INFO | typeof L_WARN | typeof L_ERROR;

export default function LogViewer({ path, version }: PreviewProps) {
  const dataRef = useRef<LogData | null>(null);
  const [rev, setRev] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [size, setSize] = useState(0);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [follow, setFollow] = useState(true);
  const [atBottom, setAtBottom] = useState(true);
  const [filter, setFilter] = useKeptState<Filter>(path, "filter", 0);
  const [query, setQuery] = useKeptState(path, "query", "");
  const [debounced, setDebounced] = useState("");
  const [current, setCurrent] = useState(-1);
  const [view, setView] = useState({ top: 0, height: 600 });
  const scrollRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const alive = useRef(true);
  const pendingShift = useRef(0);
  const stickBottom = useRef(true);
  const followRef = useRef(follow);
  followRef.current = follow;
  const countGen = useRef(0);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const enqueue = useCallback((op: () => Promise<void>) => {
    queue.current = queue.current.then(op).catch((err) => {
      if (alive.current) setError(errorMessage(err));
    });
  }, []);

  /** Counts lines before the loaded window so line numbers are absolute. */
  const countLineNumbers = useCallback(
    (upTo: number) => {
      const gen = ++countGen.current;
      const base = dataRef.current?.prepended ?? 0;
      void (async () => {
        let newlines = 0;
        for (let off = 0; off < upTo; off += IPC_MAX) {
          if (!alive.current || gen !== countGen.current) return;
          const bytes = new Uint8Array(await ipc.readFileRange(path, off, Math.min(IPC_MAX, upTo - off)));
          for (let i = 0; i < bytes.length; i++) if (bytes[i] === 10) newlines++;
          if (!bytes.length) break;
        }
        const d = dataRef.current;
        if (!d || !alive.current || gen !== countGen.current) return;
        d.firstLineNo = newlines + 1 - (d.prepended - base);
        setRev((r) => r + 1);
      })().catch(() => undefined);
    },
    [path],
  );

  const loadTail = useCallback(async () => {
    const stat = await ipc.stat(path);
    const fileSize = stat.size;
    const begin = Math.max(0, fileSize - CHUNK);
    const bytes = await readRange(path, begin, fileSize - begin);
    let off = 0;
    let headCut = false;
    if (begin > 0) {
      const nl = bytes.indexOf(10);
      if (nl >= 0 && nl < bytes.length - 1) off = nl + 1;
      else headCut = true;
    }
    const decoder = new TextDecoder("utf-8");
    const text = decoder.decode(bytes.subarray(off), { stream: true });
    const lines = splitLines(text);
    let partial = true;
    if (lines.length && lines[lines.length - 1] === "") {
      lines.pop();
      partial = false;
    }
    const codes = new Uint8Array(Math.max(16, lines.length));
    const tail = classify(lines, 0, codes, { level: 0, inTb: false });
    const data: LogData = {
      lines,
      codes,
      start: begin + off,
      end: begin + bytes.length,
      partial,
      headCut,
      firstLineNo: begin === 0 ? 1 : null,
      prepended: 0,
      maxLen: maxLength(lines, 0, 0),
      tail,
      decoder,
      limitReached: false,
    };
    if (!alive.current) return;
    dataRef.current = data;
    stickBottom.current = followRef.current || !dataRef.current;
    setSize(fileSize);
    setError(null);
    setRev((r) => r + 1);
    if (data.start > 0) countLineNumbers(data.start);
  }, [path, countLineNumbers]);

  const appendNew = useCallback(async () => {
    const d = dataRef.current;
    if (!d) return loadTail();
    const stat = await ipc.stat(path);
    if (stat.size < d.end || stat.size - d.end > MAX_APPEND) {
      // Truncated, rotated or grew enormously: start again from the tail.
      return loadTail();
    }
    if (stat.size === d.end) {
      setSize(stat.size);
      return;
    }
    const bytes = await readRange(path, d.end, stat.size - d.end);
    if (!alive.current || dataRef.current !== d) return;
    d.end += bytes.length;
    const text = d.decoder.decode(bytes, { stream: true });
    if (!text) return;
    const segs = splitLines(text);
    let from = d.lines.length;
    if (d.partial && d.lines.length) {
      from = d.lines.length - 1;
      d.lines[from] += segs.shift() ?? "";
    }
    for (const s of segs) d.lines.push(s);
    d.partial = true;
    if (d.lines.length && d.lines[d.lines.length - 1] === "" && text.endsWith("\n")) {
      d.lines.pop();
      d.partial = false;
    }
    d.codes = growCodes(d.codes, d.lines.length);
    const prevState: ClassState = from > 0 ? { level: d.codes[from - 1] & 7, inTb: (d.codes[from - 1] & TB) !== 0 } : { level: 0, inTb: false };
    d.tail = classify(d.lines, from, d.codes, from === d.lines.length ? d.tail : prevState);
    d.maxLen = maxLength(d.lines, from, d.maxLen);
    stickBottom.current = followRef.current;
    setSize(stat.size);
    setRev((r) => r + 1);
  }, [path, loadTail]);

  const loadEarlier = useCallback(() => {
    const d = dataRef.current;
    if (!d || d.start <= 0 || d.limitReached || loadingEarlier) return;
    setLoadingEarlier(true);
    enqueue(async () => {
      try {
        const cur = dataRef.current;
        if (!cur || cur.start <= 0) return;
        const end = cur.start;
        const begin = Math.max(0, end - CHUNK);
        const bytes = await readRange(path, begin, end - begin);
        if (!alive.current || dataRef.current !== cur) return;
        let off = 0;
        let found = begin === 0;
        if (begin > 0) {
          const nl = bytes.indexOf(10);
          if (nl >= 0) {
            off = nl + 1;
            found = true;
          }
        }
        const text = new TextDecoder("utf-8").decode(bytes.subarray(off));
        const segs = splitLines(text);
        const joined = segs.pop() ?? "";
        if (cur.headCut) cur.lines[0] = joined + (cur.lines[0] ?? "");
        cur.headCut = !found;
        const codes = new Uint8Array(segs.length + cur.lines.length + 16);
        classify(segs, 0, codes, { level: 0, inTb: false });
        codes.set(cur.codes.subarray(0, cur.lines.length), segs.length);
        cur.lines = segs.concat(cur.lines);
        cur.codes = codes;
        cur.start = begin + off;
        cur.prepended += segs.length;
        if (cur.firstLineNo !== null) cur.firstLineNo -= segs.length;
        if (cur.start === 0) cur.firstLineNo = 1;
        cur.maxLen = maxLength(segs, 0, cur.maxLen);
        if (cur.lines.length >= MAX_LINES) cur.limitReached = true;
        pendingShift.current += segs.length;
        stickBottom.current = false;
        setRev((r) => r + 1);
      } finally {
        if (alive.current) setLoadingEarlier(false);
      }
    });
  }, [enqueue, loadingEarlier, path]);

  // Initial load, then follow changes on disk.
  const loaded = useRef(false);
  useEffect(() => {
    if (!loaded.current) {
      loaded.current = true;
      enqueue(loadTail);
    } else {
      enqueue(appendNew);
    }
  }, [version, enqueue, loadTail, appendNew]);

  useEffect(() => {
    const t = window.setTimeout(() => setDebounced(query), query ? 250 : 0);
    return () => window.clearTimeout(t);
  }, [query]);

  const data = dataRef.current;
  const lineCount = data?.lines.length ?? 0;

  /** Visible row → line index (null = identity). */
  const rowsMap = useMemo(() => {
    const d = dataRef.current;
    if (!d || filter === 0) return null;
    const out: number[] = [];
    for (let i = 0; i < d.lines.length; i++) if ((d.codes[i] & 7) >= filter) out.push(i);
    return out;
    // `rev` tracks mutations of the data held in the ref.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rev, filter]);
  const rowCount = rowsMap ? rowsMap.length : lineCount;
  const lineAt = useCallback((row: number) => (rowsMap ? rowsMap[row] : row), [rowsMap]);

  const re = useMemo(() => {
    try {
      return queryRegExp(debounced);
    } catch {
      return null;
    }
  }, [debounced]);

  const search = useMemo(() => {
    const d = dataRef.current;
    const matches: { row: number; start: number; end: number }[] = [];
    if (!d || !re) return { matches, capped: false };
    for (let row = 0; row < rowCount; row++) {
      const line = d.lines[lineAt(row)];
      re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(line))) {
        if (!m[0].length) {
          re.lastIndex++;
          continue;
        }
        matches.push({ row, start: m.index, end: m.index + m[0].length });
        if (matches.length >= MAX_MATCHES) return { matches, capped: true };
      }
    }
    return { matches, capped: false };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [re, rev, rowsMap, rowCount]);

  const scrollToRow = useCallback((row: number) => {
    const el = scrollRef.current;
    if (!el) return;
    const top = row * ROW_H;
    if (top < el.scrollTop + ROW_H * 2 || top > el.scrollTop + el.clientHeight - ROW_H * 3) {
      el.scrollTop = Math.max(0, top - el.clientHeight / 2);
    }
  }, []);

  const goTo = useCallback(
    (i: number) => {
      const m = search.matches[i];
      if (!m) return;
      setCurrent(i);
      setFollow(false);
      scrollToRow(m.row);
    },
    [search, scrollToRow],
  );

  // A new query jumps to the last match (closest to the tail that is in view).
  const lastQuery = useRef<RegExp | null>(null);
  useEffect(() => {
    if (lastQuery.current === re) {
      setCurrent((c) => Math.min(c, search.matches.length - 1));
      return;
    }
    lastQuery.current = re;
    if (!search.matches.length) return setCurrent(-1);
    goTo(search.matches.length - 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search]);

  const nMatches = search.matches.length;
  const next = () => nMatches && goTo((current + 1) % nMatches);
  const prev = () => nMatches && goTo((current - 1 + nMatches) % nMatches);

  // Track the viewport.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let raf = 0;
    const update = () => {
      raf = 0;
      const bottom = el.scrollTop + el.clientHeight >= el.scrollHeight - ROW_H * 1.5;
      setView({ top: el.scrollTop, height: el.clientHeight });
      setAtBottom(bottom);
      if (!bottom && followRef.current && !stickBottom.current) setFollow(false);
      if (bottom && !followRef.current) setFollow(true);
      stickBottom.current = false;
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(update);
    };
    update();
    el.addEventListener("scroll", onScroll, { passive: true });
    const ro = new ResizeObserver(onScroll);
    ro.observe(el);
    return () => {
      el.removeEventListener("scroll", onScroll);
      ro.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
    // Re-attach once the scroll container exists.
  }, [data !== null]); // eslint-disable-line react-hooks/exhaustive-deps

  // Keep the view anchored after prepending, or pinned to the end when following.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (pendingShift.current) {
      const shifted = pendingShift.current;
      pendingShift.current = 0;
      let rows = shifted;
      if (rowsMap) {
        rows = 0;
        for (const i of rowsMap) {
          if (i >= shifted) break;
          rows++;
        }
      }
      el.scrollTop += rows * ROW_H;
    } else if (followRef.current) {
      stickBottom.current = true;
      el.scrollTop = el.scrollHeight;
    }
  }, [rev, rowsMap]);

  // Load earlier content when the user scrolls to the top (only when the
  // content overflows; short filtered views use the explicit button).
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !data || data.start <= 0 || data.limitReached || loadingEarlier) return;
    // Check the live position: `view` lags behind programmatic scrolls (and
    // animation frames pause while the window is hidden).
    if (el.scrollHeight > el.clientHeight + ROW_H * 4 && el.scrollTop < ROW_H * 8 && view.top < ROW_H * 8) loadEarlier();
  }, [view.top, view.height, data, rowCount, loadingEarlier, loadEarlier]);

  const toBottom = () => {
    const el = scrollRef.current;
    setFollow(true);
    if (el) {
      stickBottom.current = true;
      el.scrollTop = el.scrollHeight;
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
      e.preventDefault();
      searchRef.current?.focus();
      searchRef.current?.select();
    }
  };

  if (error && !data) return <ErrorState title="Could not read this log" detail={error} path={path} />;
  if (!data) return <LoadingState label="Reading log…" />;

  const overscan = 20;
  const first = Math.max(0, Math.floor(view.top / ROW_H) - overscan);
  const last = Math.min(rowCount, Math.ceil((view.top + view.height) / ROW_H) + overscan);
  const lastLineNo = data.firstLineNo !== null ? data.firstLineNo + lineCount - 1 : lineCount;
  const gutterCh = Math.max(4, String(lastLineNo).length + 1);
  const currentMatch = current >= 0 ? search.matches[current] : undefined;

  // Matches per visible row for highlighting.
  const matchesByRow = new Map<number, { start: number; end: number; current: boolean }[]>();
  if (nMatches) {
    let lo = 0;
    let hi = nMatches;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (search.matches[mid].row < first) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < nMatches && search.matches[i].row < last; i++) {
      const m = search.matches[i];
      const list = matchesByRow.get(m.row) ?? [];
      list.push({ start: m.start, end: m.end, current: i === current });
      matchesByRow.set(m.row, list);
    }
  }

  const rows: ReactNode[] = [];
  for (let row = first; row < last; row++) {
    const idx = lineAt(row);
    const code = data.codes[idx];
    const level = code & 7;
    const lineNo = data.firstLineNo !== null ? data.firstLineNo + idx : null;
    rows.push(
      <div
        key={idx - data.prepended}
        className={`lv-row ${LEVEL_CLASS[level]}${code & TB ? " tb" : ""}${currentMatch?.row === row ? " current" : ""}`}
        style={{ height: ROW_H, lineHeight: `${ROW_H}px` }}
      >
        <span className="lv-gutter" style={{ width: `${gutterCh + 2}ch` }}>
          {lineNo !== null ? lineNo : "·"}
        </span>
        <span className="lv-text">{renderLine(data.lines[idx], idx === 0 && data.headCut, matchesByRow.get(row))}</span>
      </div>,
    );
  }

  const levelCounts = filter ? `${rowCount.toLocaleString()} of ${lineCount.toLocaleString()} lines` : `${lineCount.toLocaleString()} lines`;
  const loadedBytes = data.end - data.start;
  const info = (
    <>
      {levelCounts}
      {data.start > 0 ? ` · last ${formatBytes(loadedBytes)} of ${formatBytes(size)}` : ` · ${formatBytes(size)}`}
    </>
  );

  return (
    <div className="pv-root" onKeyDown={onKeyDown}>
      <PreviewToolbar info={info}>
        <SearchBox
          ref={searchRef}
          value={query}
          onChange={setQuery}
          onNext={next}
          onPrev={prev}
          total={query.trim() && query === debounced ? nMatches : undefined}
          busy={query !== debounced && !!query.trim()}
          current={current}
          capped={search.capped}
          placeholder={data.start > 0 ? "Find in loaded lines" : "Find"}
          width={200}
        />
        <span className="pv-sep" />
        <select className="pv-select" value={filter} onChange={(e) => setFilter(Number(e.target.value) as Filter)} title="Filter by level" aria-label="Filter by level">
          <option value={0}>All levels</option>
          <option value={L_DEBUG}>Debug and above</option>
          <option value={L_INFO}>Info and above</option>
          <option value={L_WARN}>Warnings and errors</option>
          <option value={L_ERROR}>Errors only</option>
        </select>
        <span className="pv-sep" />
        <button
          className={`pv-text-btn lv-follow${follow ? " on" : ""}`}
          title={follow ? "Following new lines (scroll up to pause)" : "Follow new lines as the file grows"}
          aria-pressed={follow}
          onClick={() => (follow ? setFollow(false) : toBottom())}
        >
          <ArrowDownToLine size={13} /> Follow
        </button>
        {data.start > 0 && !data.limitReached && (
          <button className="pv-text-btn" title="Load the previous 2 MB" onClick={loadEarlier} disabled={loadingEarlier}>
            {loadingEarlier ? <LoaderCircle size={13} className="spin" /> : <ChevronsUp size={13} />} Earlier
          </button>
        )}
      </PreviewToolbar>
      {error && (
        <div className="pv-banner warning">
          <span className="pv-banner-text">Could not refresh: {error}</span>
        </div>
      )}
      <div className="pv-body">
        <div ref={scrollRef} className="lv-scroll" tabIndex={0}>
          {data.start > 0 && (
            <div className="lv-earlier">
              {data.limitReached ? (
                "Earlier content not loaded (line limit reached)"
              ) : loadingEarlier ? (
                <>
                  <LoaderCircle size={12} className="spin" /> Loading earlier lines…
                </>
              ) : (
                <>
                  {formatBytes(data.start)} of earlier content
                  <button className="link-btn" onClick={loadEarlier}>
                    Load earlier
                  </button>
                </>
              )}
            </div>
          )}
          {rowCount === 0 ? (
            <div className="pv-tree-empty">{lineCount === 0 ? "This log is empty." : "No lines match the level filter."}</div>
          ) : (
            <div className="lv-inner" style={{ height: rowCount * ROW_H, minWidth: `calc(${data.maxLen + gutterCh + 6}ch + 30px)` }}>
              <div className="lv-rows" style={{ transform: `translateY(${first * ROW_H}px)` }}>
                {rows}
              </div>
            </div>
          )}
        </div>
        {!atBottom && !follow && (
          <button className="btn small lv-jump" onClick={toBottom}>
            <ArrowDownToLine size={13} /> Jump to end
          </button>
        )}
      </div>
    </div>
  );
}

function renderLine(line: string, headCut: boolean, matches: { start: number; end: number; current: boolean }[] | undefined): ReactNode {
  const shown = line.length > MAX_RENDER_CHARS ? line.slice(0, MAX_RENDER_CHARS) : line;
  const more = line.length > MAX_RENDER_CHARS ? <span className="lv-more"> … {(line.length - MAX_RENDER_CHARS).toLocaleString()} more characters</span> : null;
  const prefix = headCut ? <span className="lv-more">… </span> : null;
  if (matches?.length) {
    const out: ReactNode[] = [];
    let last = 0;
    matches.forEach((m, i) => {
      if (m.start >= shown.length) return;
      if (m.start > last) out.push(shown.slice(last, m.start));
      out.push(
        <mark key={i} className={`pv-mark${m.current ? " current" : ""}`}>
          {shown.slice(m.start, Math.min(m.end, shown.length))}
        </mark>,
      );
      last = Math.min(m.end, shown.length);
    });
    if (last < shown.length) out.push(shown.slice(last));
    return (
      <>
        {prefix}
        {out}
        {more}
      </>
    );
  }
  const ts = TS_RE.exec(shown);
  const tsLen = ts ? ts[0].length : 0;
  const lvl = ownLevel(shown);
  const parts: ReactNode[] = [];
  let pos = 0;
  if (tsLen && (!lvl || lvl.index >= tsLen)) {
    parts.push(
      <span key="ts" className="lv-ts">
        {shown.slice(0, tsLen)}
      </span>,
    );
    pos = tsLen;
  }
  if (lvl && lvl.level && lvl.index >= pos) {
    parts.push(shown.slice(pos, lvl.index));
    parts.push(
      <span key="lvl" className={`lv-lvl ${LEVEL_NAME[lvl.level]}`}>
        {shown.slice(lvl.index, lvl.index + lvl.length)}
      </span>,
    );
    pos = lvl.index + lvl.length;
  }
  parts.push(shown.slice(pos));
  return (
    <>
      {prefix}
      {parts}
      {more}
    </>
  );
}
