// Generic virtualized, keyboard-navigable tree used by the JSON/YAML/TOML and
// XML viewers. Large child lists are grouped into collapsible buckets of 100
// (nested for very large lists), and only rows in view are rendered, so huge
// documents stay responsive.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode, type RefObject } from "react";
import { ChevronRight } from "lucide-react";
import { useKeptState } from "./useKept";
import "./shared.css";

export interface TreeAdapter<N> {
  /** Number of children (0 for leaves). */
  childCount(node: N): number;
  child(node: N, index: number): N;
}

interface RowBase<N> {
  id: string;
  /** The node (for buckets: the container the bucket belongs to). */
  node: N;
  indent: number;
  /** Nesting level of real nodes (buckets do not add a level). */
  level: number;
  parentId: string | null;
  expandable: boolean;
  expanded: boolean;
}

export interface NodeRow<N> extends RowBase<N> {
  kind: "node";
  /** Index within the parent container. */
  index: number;
}

export interface BucketRow<N> extends RowBase<N> {
  kind: "bucket";
  from: number;
  to: number;
}

export type TreeRow<N> = NodeRow<N> | BucketRow<N>;

export const BUCKET = 100;
export const ROOT_ID = "r";

export interface ExpandState {
  /** Nodes at levels below this are expanded by default (Infinity = all). */
  depth: number;
  /** Explicit expand/collapse choices, by row id. */
  overrides: Map<string, boolean>;
}

function bucketSize(n: number): number {
  let size = BUCKET;
  while (n / size > BUCKET) size *= BUCKET;
  return size;
}

export function isRowExpanded(state: ExpandState, id: string, level: number, bucket: boolean): boolean {
  const o = state.overrides.get(id);
  if (o !== undefined) return o;
  return bucket ? false : level < state.depth;
}

/** Visible rows for the current expansion state (stops after `maxRows`). */
export function flattenTree<N>(adapter: TreeAdapter<N>, root: N, state: ExpandState, maxRows = 3_000_000): TreeRow<N>[] {
  const rows: TreeRow<N>[] = [];
  const pushRange = (node: N, nodeId: string, level: number, indent: number, from: number, to: number) => {
    const n = to - from;
    if (n > BUCKET) {
      const size = bucketSize(n);
      for (let s = from; s < to && rows.length < maxRows; s += size) {
        const e = Math.min(s + size, to);
        const id = `${nodeId}/b${s}-${e}`;
        const expanded = isRowExpanded(state, id, level, true);
        rows.push({ kind: "bucket", id, node, indent, level, from: s, to: e, parentId: nodeId, expandable: true, expanded });
        if (expanded) pushRange(node, nodeId, level, indent + 1, s, e);
      }
      return;
    }
    for (let i = from; i < to && rows.length < maxRows; i++) {
      visit(adapter.child(node, i), `${nodeId}/${i}`, level, indent, i, nodeId);
    }
  };
  const visit = (node: N, id: string, level: number, indent: number, index: number, parentId: string | null) => {
    const count = adapter.childCount(node);
    const expanded = count > 0 && isRowExpanded(state, id, level, false);
    rows.push({ kind: "node", id, node, indent, level, index, parentId, expandable: count > 0, expanded });
    if (expanded) pushRange(node, id, level + 1, indent + 1, 0, count);
  };
  visit(root, ROOT_ID, 0, 0, 0, null);
  return rows;
}

export function nodeIdForPath(indexPath: readonly number[]): string {
  return indexPath.length ? `${ROOT_ID}/${indexPath.join("/")}` : ROOT_ID;
}

/** Row ids (nodes and buckets) that must be expanded to reveal the node at `indexPath`. */
export function ancestorIds<N>(adapter: TreeAdapter<N>, root: N, indexPath: readonly number[]): string[] {
  const ids: string[] = [];
  let node = root;
  let id = ROOT_ID;
  for (const index of indexPath) {
    ids.push(id);
    const count = adapter.childCount(node);
    if (index >= count) break;
    let from = 0;
    let to = count;
    while (to - from > BUCKET) {
      const size = bucketSize(to - from);
      const s = from + Math.floor((index - from) / size) * size;
      const e = Math.min(s + size, to);
      ids.push(`${id}/b${s}-${e}`);
      from = s;
      to = e;
    }
    node = adapter.child(node, index);
    id = `${id}/${index}`;
  }
  return ids;
}

/** Expansion state with helpers. */
export function useExpandState(path: string, initialDepth: number) {
  const [state, setState] = useKeptState<ExpandState>(path, "expanded", { depth: initialDepth, overrides: new Map() });
  const toggle = useCallback((id: string, expanded: boolean) => {
    setState((s) => {
      const overrides = new Map(s.overrides);
      overrides.set(id, !expanded);
      return { depth: s.depth, overrides };
    });
  }, [setState]);
  const setExpanded = useCallback((id: string, expanded: boolean) => {
    setState((s) => {
      if (s.overrides.get(id) === expanded) return s;
      const overrides = new Map(s.overrides);
      overrides.set(id, expanded);
      return { depth: s.depth, overrides };
    });
  }, [setState]);
  const expandIds = useCallback((ids: string[]) => {
    setState((s) => {
      let changed = false;
      const overrides = new Map(s.overrides);
      for (const id of ids) {
        if (overrides.get(id) !== true) {
          overrides.set(id, true);
          changed = true;
        }
      }
      return changed ? { depth: s.depth, overrides } : s;
    });
  }, [setState]);
  const setDepth = useCallback((depth: number) => setState({ depth, overrides: new Map() }), [setState]);
  return { state, toggle, setExpanded, expandIds, setDepth };
}

/** Wraps occurrences of `re` in `text` with highlight marks. */
export function highlightText(text: string, re: RegExp | null, current = false): ReactNode {
  if (!re || !text) return text;
  re.lastIndex = 0;
  const out: ReactNode[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  let n = 0;
  while ((m = re.exec(text)) && n < 200) {
    if (m[0].length === 0) {
      re.lastIndex++;
      continue;
    }
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push(
      <mark key={n++} className={`pv-mark${current ? " current" : ""}`}>
        {m[0]}
      </mark>,
    );
    last = m.index + m[0].length;
  }
  if (!out.length) return text;
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export interface TreeViewProps<N> {
  rows: TreeRow<N>[];
  rowHeight?: number;
  renderRow: (row: TreeRow<N>) => ReactNode;
  onToggle: (row: TreeRow<N>) => void;
  selectedId: string | null;
  onSelect: (id: string) => void;
  /** Scroll this row into view whenever `scrollToken` changes. */
  scrollToId?: string | null;
  scrollToken?: number;
  /** Where the tree starts, and where its place is noted when it goes. */
  place: RefObject<number>;
  currentMatchId?: string | null;
  onContextMenu?: (row: TreeRow<N>, e: MouseEvent) => void;
  /** Extra keyboard handling (e.g. copy); return true when handled. */
  onKey?: (e: KeyboardEvent, row: TreeRow<N> | null) => boolean;
  emptyText?: string;
}

const INDENT = 14;

function TreeViewInner<N>({
  rows,
  rowHeight = 20,
  renderRow,
  onToggle,
  selectedId,
  onSelect,
  scrollToId,
  scrollToken,
  place,
  currentMatchId,
  onContextMenu,
  onKey,
  emptyText = "Empty",
}: TreeViewProps<N>) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ top: 0, height: 600 });
  const indexById = useMemo(() => {
    const m = new Map<string, number>();
    rows.forEach((r, i) => m.set(r.id, i));
    return m;
  }, [rows]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let raf = 0;
    const update = () => {
      raf = 0;
      setView({ top: el.scrollTop, height: el.clientHeight });
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(update);
    };
    el.scrollTop = place.current;
    update();
    el.addEventListener("scroll", onScroll, { passive: true });
    const ro = new ResizeObserver(onScroll);
    ro.observe(el);
    return () => {
      place.current = el.scrollTop;
      el.removeEventListener("scroll", onScroll);
      ro.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
  }, [place]);

  const scrollIntoView = useCallback(
    (index: number, center = false) => {
      const el = scrollRef.current;
      if (!el || index < 0) return;
      const top = index * rowHeight;
      if (center) {
        el.scrollTop = Math.max(0, top - el.clientHeight / 2 + rowHeight / 2);
      } else if (top < el.scrollTop) {
        el.scrollTop = top;
      } else if (top + rowHeight > el.scrollTop + el.clientHeight) {
        el.scrollTop = top + rowHeight - el.clientHeight;
      }
    },
    [rowHeight],
  );

  // Scroll requests wait until the requested row exists (its ancestors may
  // still be expanding), then are consumed once.
  const pendingScroll = useRef<string | null>(null);
  useEffect(() => {
    if (scrollToken) pendingScroll.current = scrollToId ?? null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollToken]);
  useEffect(() => {
    const id = pendingScroll.current;
    if (!id) return;
    const index = indexById.get(id);
    if (index === undefined) return;
    pendingScroll.current = null;
    const el = scrollRef.current;
    const top = index * rowHeight;
    const visible = el && top >= el.scrollTop && top + rowHeight <= el.scrollTop + el.clientHeight;
    if (!visible) scrollIntoView(index, true);
  }, [scrollToken, indexById, rowHeight, scrollIntoView]);

  const selectIndex = (index: number) => {
    if (!rows.length) return;
    const i = Math.max(0, Math.min(rows.length - 1, index));
    onSelect(rows[i].id);
    scrollIntoView(i);
  };

  const handleKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const index = selectedId != null ? (indexById.get(selectedId) ?? -1) : -1;
    const row = index >= 0 ? rows[index] : null;
    if (onKey?.(e, row)) return;
    const page = Math.max(1, Math.floor((scrollRef.current?.clientHeight ?? 400) / rowHeight) - 1);
    switch (e.key) {
      case "ArrowDown":
        selectIndex(index + 1);
        break;
      case "ArrowUp":
        selectIndex(index < 0 ? 0 : index - 1);
        break;
      case "PageDown":
        selectIndex(index + page);
        break;
      case "PageUp":
        selectIndex(index - page);
        break;
      case "Home":
        selectIndex(0);
        break;
      case "End":
        selectIndex(rows.length - 1);
        break;
      case "ArrowRight":
        if (!row) selectIndex(0);
        else if (row.expandable && !row.expanded) onToggle(row);
        else if (row.expanded) selectIndex(index + 1);
        else return;
        break;
      case "ArrowLeft":
        if (!row) return;
        if (row.expandable && row.expanded) onToggle(row);
        else if (row.parentId) {
          // Buckets report the container as parent; prefer the enclosing bucket if visible.
          let p = index - 1;
          while (p >= 0 && rows[p].indent >= row.indent) p--;
          selectIndex(p >= 0 ? p : (indexById.get(row.parentId) ?? 0));
        }
        break;
      case "Enter":
      case " ":
        if (row?.expandable) onToggle(row);
        else return;
        break;
      default:
        return;
    }
    e.preventDefault();
  };

  const total = rows.length * rowHeight;
  const overscan = 12;
  const start = Math.max(0, Math.floor(view.top / rowHeight) - overscan);
  const end = Math.min(rows.length, Math.ceil((view.top + view.height) / rowHeight) + overscan);
  const visible = rows.slice(start, end);

  return (
    <div ref={scrollRef} className="pv-tree" tabIndex={0} onKeyDown={handleKey} role="tree">
      {rows.length === 0 ? (
        <div className="pv-tree-empty">{emptyText}</div>
      ) : (
        <div className="pv-tree-inner" style={{ height: total }}>
          <div className="pv-tree-rows" style={{ transform: `translateY(${start * rowHeight}px)` }}>
            {visible.map((row) => (
              <div
                key={row.id}
                role="treeitem"
                aria-expanded={row.expandable ? row.expanded : undefined}
                aria-selected={row.id === selectedId}
                className={`pv-tree-row${row.id === selectedId ? " selected" : ""}${row.id === currentMatchId ? " current-match" : ""}`}
                style={{ height: rowHeight, paddingLeft: 6 + row.indent * INDENT }}
                onMouseDown={() => onSelect(row.id)}
                onDoubleClick={() => row.expandable && onToggle(row)}
                onContextMenu={onContextMenu ? (e) => onContextMenu(row, e) : undefined}
              >
                {row.expandable ? (
                  <span
                    className={`pv-tree-caret${row.expanded ? " open" : ""}`}
                    onMouseDown={(e) => {
                      e.stopPropagation();
                      onSelect(row.id);
                      onToggle(row);
                    }}
                  >
                    <ChevronRight size={12} />
                  </span>
                ) : (
                  <span className="pv-tree-caret" />
                )}
                {renderRow(row)}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export const TreeView = memo(TreeViewInner) as typeof TreeViewInner;
