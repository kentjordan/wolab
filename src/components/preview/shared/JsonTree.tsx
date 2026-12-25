// Collapsible, searchable tree for JSON-like values (JSON, YAML, TOML).
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode, type RefObject } from "react";
import { ChevronsDownUp, ChevronsUpDown, Copy, Route } from "lucide-react";
import { ToolbarButton } from "../PreviewToolbar";
import { SearchBox } from "./SearchBox";
import { openContextMenu } from "../../../state/ui";
import { ROOT_ID, TreeView, ancestorIds, flattenTree, highlightText, nodeIdForPath, useExpandState, type TreeAdapter, type TreeRow } from "./TreeView";
import { useKeptRef, useKeptState } from "./useKept";
import { copyText, queryRegExp } from "./util";
import "./shared.css";

export type Seg = string | number;

export interface JNode {
  key: Seg | null;
  value: unknown;
  path: Seg[];
}

const keyCache = new WeakMap<object, string[]>();

function objectKeys(obj: object): string[] {
  let keys = keyCache.get(obj);
  if (!keys) {
    keys = Object.keys(obj);
    keyCache.set(obj, keys);
  }
  return keys;
}

export function isContainer(v: unknown): v is object {
  return typeof v === "object" && v !== null && !(v instanceof Date) && !ArrayBuffer.isView(v) && !(v instanceof ArrayBuffer);
}

function count(v: unknown): number {
  if (!isContainer(v)) return 0;
  return Array.isArray(v) ? v.length : objectKeys(v).length;
}

export const jsonAdapter: TreeAdapter<JNode> = {
  childCount: (n) => count(n.value),
  child(n, i) {
    const v = n.value as Record<string, unknown> | unknown[];
    if (Array.isArray(v)) return { key: i, value: v[i], path: [...n.path, i] };
    const k = objectKeys(v)[i];
    return { key: k, value: (v as Record<string, unknown>)[k], path: [...n.path, k] };
  },
};

const IDENT = /^[A-Za-z_$][\w$]*$/;

export function jsonPath(path: readonly Seg[]): string {
  let out = "$";
  for (const seg of path) {
    if (typeof seg === "number") out += `[${seg}]`;
    else if (IDENT.test(seg)) out += `.${seg}`;
    else out += `[${JSON.stringify(seg)}]`;
  }
  return out;
}

function replacer(_k: string, v: unknown) {
  if (typeof v === "bigint") return v.toString();
  if (v instanceof Uint8Array) return `<binary ${v.length} bytes>`;
  return v;
}

export function valueToText(v: unknown): string {
  if (typeof v === "string") return v;
  if (v === undefined) return "undefined";
  if (typeof v === "bigint") return v.toString();
  if (v instanceof Date) return isNaN(v.getTime()) ? String(v) : v.toISOString();
  try {
    return JSON.stringify(v, replacer, 2) ?? String(v);
  } catch {
    return String(v);
  }
}

type Kind = "string" | "number" | "boolean" | "null" | "date" | "binary" | "array" | "object" | "other";

function kindOf(v: unknown): Kind {
  if (v === null || v === undefined) return "null";
  if (typeof v === "string") return "string";
  if (typeof v === "number" || typeof v === "bigint") return "number";
  if (typeof v === "boolean") return "boolean";
  if (v instanceof Date) return "date";
  if (ArrayBuffer.isView(v) || v instanceof ArrayBuffer) return "binary";
  if (Array.isArray(v)) return "array";
  if (typeof v === "object") return "object";
  return "other";
}

const MAX_STRING = 400;

/** Display text of a primitive (strings quoted and escaped). */
function primitiveText(v: unknown): string {
  const k = kindOf(v);
  if (k === "string") {
    const s = v as string;
    const shown = s.length > MAX_STRING ? `${s.slice(0, MAX_STRING)}…` : s;
    return JSON.stringify(shown);
  }
  if (k === "null") return v === null ? "null" : "undefined";
  if (k === "date") return valueToText(v);
  if (k === "binary") return `<binary ${(v as ArrayBufferView).byteLength ?? 0} bytes>`;
  return String(v);
}

/** Text matched by search for a node's value (strings unquoted). */
function searchableValue(v: unknown): string | null {
  const k = kindOf(v);
  if (k === "array" || k === "object") return null;
  if (k === "string") return v as string;
  return primitiveText(v);
}

function preview(v: object): string {
  const parts: string[] = [];
  let len = 0;
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length && len < 80; i++) {
      const c = v[i];
      const t = isContainer(c) ? (Array.isArray(c) ? "[…]" : "{…}") : primitiveText(c).slice(0, 40);
      parts.push(t);
      len += t.length + 2;
    }
    return `[${parts.join(", ")}${parts.length < v.length ? ", …" : ""}]`;
  }
  const keys = objectKeys(v);
  for (let i = 0; i < keys.length && len < 80; i++) {
    const c = (v as Record<string, unknown>)[keys[i]];
    const t = `${keys[i]}: ${isContainer(c) ? (Array.isArray(c) ? "[…]" : "{…}") : primitiveText(c).slice(0, 40)}`;
    parts.push(t);
    len += t.length + 2;
  }
  return `{${parts.join(", ")}${parts.length < keys.length ? ", …" : ""}}`;
}

interface Match {
  indexPath: number[];
  id: string;
}

const MAX_MATCHES = 10000;

function searchValue(root: unknown, re: RegExp): { matches: Match[]; capped: boolean } {
  const matches: Match[] = [];
  const test = (s: string) => {
    re.lastIndex = 0;
    return re.test(s);
  };
  // Iterative DFS in document order.
  const stack: { v: unknown; path: number[]; key: Seg | null }[] = [{ v: root, path: [], key: null }];
  while (stack.length) {
    const { v, path, key } = stack.pop()!;
    const keyHit = typeof key === "string" && test(key);
    const sv = searchableValue(v);
    if (keyHit || (sv !== null && test(sv))) {
      matches.push({ indexPath: path, id: nodeIdForPath(path) });
      if (matches.length >= MAX_MATCHES) return { matches, capped: true };
    }
    if (isContainer(v)) {
      if (Array.isArray(v)) {
        for (let i = v.length - 1; i >= 0; i--) stack.push({ v: v[i], path: [...path, i], key: i });
      } else {
        const keys = objectKeys(v);
        for (let i = keys.length - 1; i >= 0; i--) {
          stack.push({ v: (v as Record<string, unknown>)[keys[i]], path: [...path, i], key: keys[i] });
        }
      }
    }
  }
  return { matches, capped: false };
}

/** Counts nodes up to `limit` (used to pick a sensible initial expansion). */
export function countNodes(root: unknown, limit: number): number {
  let n = 0;
  const stack: unknown[] = [root];
  while (stack.length && n < limit) {
    const v = stack.pop();
    n++;
    if (isContainer(v)) {
      if (Array.isArray(v)) for (const c of v) stack.push(c);
      else for (const k of objectKeys(v)) stack.push((v as Record<string, unknown>)[k]);
    }
  }
  return n;
}

function initialDepth(value: unknown): number {
  const n = countNodes(value, 50001);
  if (n <= 400) return Infinity;
  if (n <= 50000) return 2;
  return 1;
}

export interface JsonTreeController {
  rows: TreeRow<JNode>[];
  expandAll: () => void;
  collapseAll: () => void;
  expandToDepth: (depth: number) => void;
  depth: number;
  query: string;
  setQuery: (q: string) => void;
  total: number;
  current: number;
  capped: boolean;
  /** The query is still being debounced/searched. */
  pending: boolean;
  next: () => void;
  prev: () => void;
  view: ReactNode;
}

/** Tree state + rendered view for a JSON-like value from the file `path`. */
export function useJsonTree(path: string, value: unknown, rootLabel?: string): JsonTreeController {
  const root = useMemo<JNode>(() => ({ key: null, value, path: [] }), [value]);
  const expand = useExpandState(path, useMemo(() => initialDepth(value), [value]));
  const [selectedId, setSelectedId] = useKeptState<string | null>(path, "selected", ROOT_ID);
  const place = useKeptRef(path, "top", 0);
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const [current, setCurrent] = useState(-1);
  const [scroll, setScroll] = useState<{ id: string | null; token: number }>({ id: null, token: 0 });

  useEffect(() => {
    const t = window.setTimeout(() => setDebounced(query), query ? 200 : 0);
    return () => window.clearTimeout(t);
  }, [query]);

  const re = useMemo(() => {
    try {
      return queryRegExp(debounced);
    } catch {
      return null;
    }
  }, [debounced]);

  const search = useMemo(() => (re ? searchValue(value, re) : { matches: [], capped: false }), [value, re]);

  const rows = useMemo(() => flattenTree(jsonAdapter, root, expand.state), [root, expand.state]);

  const goTo = useCallback(
    (i: number) => {
      const m = search.matches[i];
      if (!m) return;
      setCurrent(i);
      expand.expandIds(ancestorIds(jsonAdapter, root, m.indexPath));
      setSelectedId(m.id);
      setScroll((s) => ({ id: m.id, token: s.token + 1 }));
    },
    [search, root, expand],
  );

  // New search: jump to the first match.
  const goToRef = useRef(goTo);
  goToRef.current = goTo;
  useEffect(() => {
    setCurrent(-1);
    if (search.matches.length) goToRef.current(0);
  }, [search]);

  const next = useCallback(() => {
    const n = search.matches.length;
    if (n) goTo((current + 1) % n);
  }, [search, current, goTo]);
  const prev = useCallback(() => {
    const n = search.matches.length;
    if (n) goTo((current - 1 + n) % n);
  }, [search, current, goTo]);

  const currentId = current >= 0 ? (search.matches[current]?.id ?? null) : null;

  const copyValue = useCallback((n: JNode) => void copyText(valueToText(n.value)), []);
  const copyPath = useCallback((n: JNode) => void copyText(jsonPath(n.path)), []);

  const onContextMenu = useCallback(
    (row: TreeRow<JNode>, e: MouseEvent) => {
      setSelectedId(row.id);
      const n = row.node;
      openContextMenu(e, [
        { label: "Copy value", action: () => copyValue(n) },
        { label: "Copy JSON path", action: () => copyPath(n) },
        ...(typeof n.key === "string" ? [{ label: "Copy key", action: () => void copyText(String(n.key)) }] : []),
        { label: "", separator: true },
        { label: row.expanded ? "Collapse" : "Expand", disabled: !row.expandable, action: () => expand.toggle(row.id, row.expanded) },
        {
          label: "Expand all children",
          disabled: row.kind !== "node" || !row.expandable,
          action: () => {
            const ids: string[] = [];
            const walk = (node: JNode, id: string, depth: number) => {
              if (depth > 64 || ids.length > 20000) return;
              const c = jsonAdapter.childCount(node);
              if (!c) return;
              ids.push(id);
              if (c > 100) return;
              for (let i = 0; i < c; i++) walk(jsonAdapter.child(node, i), `${id}/${i}`, depth + 1);
            };
            walk(n, row.id, 0);
            expand.expandIds(ids);
          },
        },
      ]);
    },
    [copyValue, copyPath, expand],
  );

  const renderRow = useCallback(
    (row: TreeRow<JNode>) => {
      const isCurrent = row.id === currentId;
      if (row.kind === "bucket") {
        return (
          <span className="tv-bucket">
            [{row.from.toLocaleString()} … {(row.to - 1).toLocaleString()}]
          </span>
        );
      }
      const n = row.node;
      const v = n.value;
      const kind = kindOf(v);
      let keyEl: ReactNode = null;
      if (n.key === null) {
        keyEl = rootLabel ? <span className="tv-index">{rootLabel}</span> : null;
      } else if (typeof n.key === "number") {
        keyEl = <span className="tv-index">{n.key}</span>;
      } else {
        keyEl = <span className="tv-key">{highlightText(n.key, re, isCurrent)}</span>;
      }
      let valueEl: ReactNode;
      if (kind === "array" || kind === "object") {
        const c = count(v);
        valueEl = (
          <>
            <span className="tv-punct">{kind === "array" ? "[" : "{"}</span>
            {!row.expanded && c > 0 && <span className="tv-summary">…</span>}
            <span className="tv-punct">{kind === "array" ? "]" : "}"}</span>
            <span className="tv-count">
              {c.toLocaleString()} {kind === "array" ? (c === 1 ? "item" : "items") : c === 1 ? "key" : "keys"}
            </span>
            {!row.expanded && c > 0 && <span className="tv-preview">{preview(v as object)}</span>}
          </>
        );
      } else {
        valueEl = <span className={`tv-${kind === "other" ? "null" : kind === "binary" ? "null" : kind}`}>{highlightText(primitiveText(v), re, isCurrent)}</span>;
      }
      return (
        <>
          {keyEl}
          {keyEl && <span className="tv-punct">: </span>}
          {valueEl}
          <span className="pv-tree-actions">
            <button
              title="Copy value"
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                copyValue(n);
              }}
            >
              <Copy size={11} /> value
            </button>
            <button
              title={`Copy path ${jsonPath(n.path)}`}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                copyPath(n);
              }}
            >
              <Route size={11} /> path
            </button>
          </span>
        </>
      );
    },
    [currentId, re, rootLabel, copyValue, copyPath],
  );

  const selectedRow = useMemo(() => rows.find((r) => r.id === selectedId) ?? null, [rows, selectedId]);

  const view = (
    <div className="pv-jtree">
      <TreeView
        rows={rows}
        renderRow={renderRow}
        onToggle={(row) => expand.toggle(row.id, row.expanded)}
        selectedId={selectedId}
        onSelect={setSelectedId}
        scrollToId={scroll.id}
        scrollToken={scroll.token}
        place={place}
        currentMatchId={currentId}
        onContextMenu={onContextMenu}
        onKey={(e, row) => {
          if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "c" && row && !window.getSelection()?.toString()) {
            if (e.shiftKey) copyPath(row.node);
            else copyValue(row.node);
            e.preventDefault();
            return true;
          }
          return false;
        }}
      />
      <div className="pv-jtree-status">
        {selectedRow && selectedRow.kind === "node" ? (
          <>
            <span className="pv-jtree-path" title="JSON path of the selected node">
              {jsonPath(selectedRow.node.path)}
            </span>
            <button className="pv-text-btn" title="Copy JSON path (⇧⌘C)" onClick={() => copyPath(selectedRow.node)}>
              <Route size={12} /> Copy path
            </button>
            <button className="pv-text-btn" title="Copy value (⌘C)" onClick={() => copyValue(selectedRow.node)}>
              <Copy size={12} /> Copy value
            </button>
          </>
        ) : (
          <span className="pv-jtree-path muted">Select a node to see its path</span>
        )}
      </div>
    </div>
  );

  return {
    rows,
    expandAll: () => expand.setDepth(Infinity),
    collapseAll: () => expand.setDepth(1),
    expandToDepth: (d: number) => expand.setDepth(d),
    depth: expand.state.depth,
    query,
    setQuery,
    total: search.matches.length,
    current,
    capped: search.capped,
    pending: query !== debounced,
    next,
    prev,
    view,
  };
}

/** Toolbar controls for a JSON tree: search, expand/collapse, depth. */
export function JsonTreeControls({ ctrl, searchRef }: { ctrl: JsonTreeController; searchRef?: RefObject<HTMLInputElement | null> }) {
  const depthValue = ctrl.depth === Infinity ? "all" : String(ctrl.depth);
  return (
    <>
      <SearchBox
        ref={searchRef}
        value={ctrl.query}
        onChange={ctrl.setQuery}
        onNext={ctrl.next}
        onPrev={ctrl.prev}
        total={ctrl.query.trim() && !ctrl.pending ? ctrl.total : undefined}
        current={ctrl.current}
        capped={ctrl.capped}
        busy={ctrl.pending && !!ctrl.query.trim()}
        placeholder="Find keys & values"
        width={190}
      />
      <span className="pv-sep" />
      <ToolbarButton title="Expand all" onClick={ctrl.expandAll}>
        <ChevronsUpDown size={14} />
      </ToolbarButton>
      <ToolbarButton title="Collapse all" onClick={ctrl.collapseAll}>
        <ChevronsDownUp size={14} />
      </ToolbarButton>
      <select
        className="pv-select"
        title="Expand to depth"
        aria-label="Expand to depth"
        value={["1", "2", "3", "4", "5", "all"].includes(depthValue) ? depthValue : ""}
        onChange={(e) => ctrl.expandToDepth(e.target.value === "all" ? Infinity : Number(e.target.value))}
      >
        <option value="" disabled>
          Depth
        </option>
        <option value="1">Depth 1</option>
        <option value="2">Depth 2</option>
        <option value="3">Depth 3</option>
        <option value="4">Depth 4</option>
        <option value="5">Depth 5</option>
        <option value="all">All levels</option>
      </select>
    </>
  );
}
