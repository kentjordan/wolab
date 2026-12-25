// XML viewer: parses with DOMParser (inert, no scripts or network) and shows a
// collapsible element tree with attributes, text, comments and CDATA, plus
// search and a raw source view.
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { ChevronsDownUp, ChevronsUpDown, CircleExclamationPoint, Code } from "lucide-react";
import { PreviewToolbar, ToolbarButton } from "../PreviewToolbar";
import type { PreviewProps } from "../types";
import { openContextMenu } from "../../../state/ui";
import { MonacoView } from "../shared/MonacoView";
import { SearchBox } from "../shared/SearchBox";
import { ROOT_ID, TreeView, ancestorIds, flattenTree, highlightText, nodeIdForPath, useExpandState, type TreeAdapter, type TreeRow } from "../shared/TreeView";
import { useKeptRef, useKeptState } from "../shared/useKept";
import { useTextFile } from "../shared/useTextFile";
import { ErrorState, LoadingState, ReloadBar } from "../shared/ViewerStates";
import { copyText, formatBytes, queryRegExp } from "../shared/util";
import "./structured.css";

type Mode = "tree" | "raw";

interface XmlError {
  message: string;
  line?: number;
  column?: number;
}

function parseXml(text: string): { doc: Document | null; error: XmlError | null } {
  const doc = new DOMParser().parseFromString(text, "application/xml");
  const pe = doc.getElementsByTagName("parsererror")[0];
  if (!pe) return { doc, error: null };
  const raw = (pe.textContent ?? "").replace(/\s+/g, " ").trim();
  const webkit = /line (\d+) at column (\d+):\s*(.+?)(?:Below is a rendering.*)?$/i.exec(raw);
  if (webkit) return { doc: null, error: { line: Number(webkit[1]), column: Number(webkit[2]), message: webkit[3].trim() } };
  const gecko = /Line Number (\d+), Column (\d+)/i.exec(raw);
  if (gecko) return { doc: null, error: { line: Number(gecko[1]), column: Number(gecko[2]), message: raw.replace(/Location:.*$/, "").trim() } };
  return { doc: null, error: { message: raw || "The document is not well-formed XML." } };
}

const INLINE_TEXT = 120;
const childCache = new WeakMap<Node, Node[]>();

function isBlankText(n: Node): boolean {
  return n.nodeType === Node.TEXT_NODE && !(n.nodeValue ?? "").trim();
}

function meaningfulChildren(n: Node): Node[] {
  let kids = childCache.get(n);
  if (!kids) {
    kids = [];
    for (let c = n.firstChild; c; c = c.nextSibling) {
      if (isBlankText(c)) continue;
      kids.push(c);
    }
    childCache.set(n, kids);
  }
  return kids;
}

/** Elements whose only content is a short single-line text are shown on one row. */
function inlineText(el: Node): string | null {
  if (el.nodeType !== Node.ELEMENT_NODE) return null;
  const kids = meaningfulChildren(el);
  if (kids.length !== 1 || kids[0].nodeType !== Node.TEXT_NODE) return null;
  const t = (kids[0].nodeValue ?? "").trim();
  return t.length <= INLINE_TEXT && !t.includes("\n") ? t : null;
}

const xmlAdapter: TreeAdapter<Node> = {
  childCount(n) {
    if (n.nodeType !== Node.ELEMENT_NODE && n.nodeType !== Node.DOCUMENT_NODE) return 0;
    if (inlineText(n) !== null) return 0;
    return meaningfulChildren(n).length;
  },
  child: (n, i) => meaningfulChildren(n)[i],
};

function collapse(s: string, max = 400): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

function textForSearch(n: Node): string[] {
  switch (n.nodeType) {
    case Node.ELEMENT_NODE: {
      const el = n as Element;
      const parts = [el.nodeName];
      for (const a of Array.from(el.attributes)) parts.push(a.name, a.value);
      const inline = inlineText(el);
      if (inline !== null) parts.push(inline);
      return parts;
    }
    case Node.TEXT_NODE:
    case Node.CDATA_SECTION_NODE:
    case Node.COMMENT_NODE:
      return [n.nodeValue ?? ""];
    case Node.PROCESSING_INSTRUCTION_NODE:
      return [(n as ProcessingInstruction).target, n.nodeValue ?? ""];
    default:
      return [];
  }
}

function xpathOf(n: Node): string {
  const parts: string[] = [];
  let cur: Node | null = n;
  while (cur && cur.nodeType !== Node.DOCUMENT_NODE) {
    const parent: Node | null = cur.parentNode;
    if (cur.nodeType === Node.ELEMENT_NODE) {
      const name = cur.nodeName;
      let index = 0;
      let same = 0;
      if (parent) {
        for (let s = parent.firstChild; s; s = s.nextSibling) {
          if (s.nodeType === Node.ELEMENT_NODE && s.nodeName === name) {
            same++;
            if (s === cur) index = same;
          }
        }
      }
      parts.unshift(same > 1 ? `${name}[${index}]` : name);
    } else if (cur.nodeType === Node.TEXT_NODE || cur.nodeType === Node.CDATA_SECTION_NODE) {
      parts.unshift("text()");
    } else if (cur.nodeType === Node.COMMENT_NODE) {
      parts.unshift("comment()");
    }
    cur = parent;
  }
  return `/${parts.join("/")}`;
}

export default function XMLViewer({ path, url, version }: PreviewProps) {
  const file = useTextFile(path, version, url);
  const parsed = useMemo(() => (file.text == null ? null : parseXml(file.text)), [file.text]);
  const [mode, setMode] = useKeptState<Mode>(path, "mode", "tree");
  const [token, setToken] = useState(0);

  if (file.text == null) {
    if (file.error) return <ErrorState title="Could not open this file" detail={file.error} path={path} />;
    return <LoadingState label="Loading XML…" />;
  }
  if (!file.text.trim()) return <ErrorState title="This XML file is empty" />;

  const error = parsed?.error ?? null;
  const showRaw = mode === "raw" || !parsed?.doc;
  const switcher = (
    <div className="segmented" role="tablist">
      <button className={!showRaw ? "on" : ""} disabled={!parsed?.doc} onClick={() => setMode("tree")} role="tab" aria-selected={!showRaw}>
        Tree
      </button>
      <button className={showRaw ? "on" : ""} onClick={() => setMode("raw")} role="tab" aria-selected={showRaw}>
        Raw
      </button>
    </div>
  );

  if (!showRaw && parsed?.doc) {
    return <XmlTree path={path} doc={parsed.doc} size={file.size} switcher={switcher} reloading={file.loading} />;
  }

  return (
    <div className="pv-root">
      <PreviewToolbar info={<>{error ? "Invalid XML · " : ""}{formatBytes(file.size)}</>}>{switcher}</PreviewToolbar>
      {error && (
        <div className="pv-banner error">
          <CircleExclamationPoint size={13} />
          <span className="pv-banner-text">
            <strong>XML parse error</strong>
            {error.line ? (
              <>
                {" "}
                at{" "}
                <button className="link-btn" onClick={() => setToken((t) => t + 1)}>
                  line {error.line}
                  {error.column ? `, column ${error.column}` : ""}
                </button>
              </>
            ) : null}
            : {error.message}
          </span>
        </div>
      )}
      <div className="pv-body">
        <ReloadBar active={file.loading} />
        <MonacoView
          path={path}
          value={file.text}
          language="xml"
          marker={error?.line ? { line: error.line, column: error.column, message: error.message } : null}
          revealLine={error?.line}
          revealToken={error?.line ? token + 1 : 0}
        />
      </div>
    </div>
  );
}

interface Match {
  indexPath: number[];
  id: string;
}

const MAX_MATCHES = 10000;

function XmlTree({ path, doc, size, switcher, reloading }: { path: string; doc: Document; size: number; switcher: ReactNode; reloading: boolean }) {
  const expand = useExpandState(path, 3);
  const [selectedId, setSelectedId] = useKeptState<string | null>(path, "selected", ROOT_ID);
  const place = useKeptRef(path, "top", 0);
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const [current, setCurrent] = useState(-1);
  const [scroll, setScroll] = useState<{ id: string | null; token: number }>({ id: null, token: 0 });
  const searchRef = useRef<HTMLInputElement>(null);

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

  const elementCount = useMemo(() => doc.getElementsByTagName("*").length, [doc]);

  const search = useMemo(() => {
    const matches: Match[] = [];
    if (!re) return { matches, capped: false };
    const test = (s: string) => {
      re.lastIndex = 0;
      return re.test(s);
    };
    const walk = (n: Node, path: number[]): boolean => {
      if (textForSearch(n).some(test)) {
        matches.push({ indexPath: path, id: nodeIdForPath(path) });
        if (matches.length >= MAX_MATCHES) return false;
      }
      if (xmlAdapter.childCount(n) === 0) return true;
      const kids = meaningfulChildren(n);
      for (let i = 0; i < kids.length; i++) if (!walk(kids[i], [...path, i])) return false;
      return true;
    };
    const complete = walk(doc, []);
    return { matches, capped: !complete };
  }, [doc, re]);

  const rows = useMemo(() => flattenTree(xmlAdapter, doc as Node, expand.state), [doc, expand.state]);

  const goTo = useCallback(
    (i: number) => {
      const m = search.matches[i];
      if (!m) return;
      setCurrent(i);
      expand.expandIds(ancestorIds(xmlAdapter, doc as Node, m.indexPath));
      setSelectedId(m.id);
      setScroll((s) => ({ id: m.id, token: s.token + 1 }));
    },
    [search, doc, expand],
  );
  const goToRef = useRef(goTo);
  goToRef.current = goTo;
  useEffect(() => {
    setCurrent(-1);
    if (search.matches.length) goToRef.current(0);
  }, [search]);

  const n = search.matches.length;
  const next = () => n && goTo((current + 1) % n);
  const prev = () => n && goTo((current - 1 + n) % n);
  const currentId = current >= 0 ? (search.matches[current]?.id ?? null) : null;

  const renderRow = useCallback(
    (row: TreeRow<Node>): ReactNode => {
      const hl = (s: string) => highlightText(s, re, row.id === currentId);
      if (row.kind === "bucket") {
        return (
          <span className="tv-bucket">
            [{row.from.toLocaleString()} … {(row.to - 1).toLocaleString()}]
          </span>
        );
      }
      const node = row.node;
      switch (node.nodeType) {
        case Node.DOCUMENT_NODE:
          return <span className="xv-doc">XML document</span>;
        case Node.ELEMENT_NODE: {
          const el = node as Element;
          const attrs = Array.from(el.attributes);
          const inline = inlineText(el);
          const kids = meaningfulChildren(el).length;
          const empty = kids === 0;
          const open = (
            <>
              <span className="xv-punct">&lt;</span>
              <span className="xv-tag">{hl(el.nodeName)}</span>
              {attrs.map((a) => (
                <span key={a.name}>
                  {" "}
                  <span className="xv-attr">{hl(a.name)}</span>
                  <span className="xv-punct">=</span>
                  <span className="xv-value">"{hl(collapse(a.value, 200))}"</span>
                </span>
              ))}
              <span className="xv-punct">{empty ? " />" : ">"}</span>
            </>
          );
          const close = (
            <>
              <span className="xv-punct">&lt;/</span>
              <span className="xv-tag">{el.nodeName}</span>
              <span className="xv-punct">&gt;</span>
            </>
          );
          if (inline !== null) {
            return (
              <>
                {open}
                <span className="xv-text">{hl(inline)}</span>
                {close}
              </>
            );
          }
          if (empty) return open;
          return (
            <>
              {open}
              {!row.expanded && (
                <>
                  <span className="tv-summary">…</span>
                  {close}
                  <span className="tv-count">
                    {kids.toLocaleString()} {kids === 1 ? "child" : "children"}
                  </span>
                </>
              )}
            </>
          );
        }
        case Node.TEXT_NODE:
          return <span className="xv-text">{hl(collapse(node.nodeValue ?? ""))}</span>;
        case Node.CDATA_SECTION_NODE:
          return (
            <span className="xv-cdata">
              &lt;![CDATA[{hl(collapse(node.nodeValue ?? ""))}]]&gt;
            </span>
          );
        case Node.COMMENT_NODE:
          return <span className="xv-comment">&lt;!-- {hl(collapse(node.nodeValue ?? ""))} --&gt;</span>;
        case Node.PROCESSING_INSTRUCTION_NODE:
          return (
            <span className="xv-pi">
              &lt;?{(node as ProcessingInstruction).target} {hl(collapse(node.nodeValue ?? ""))}?&gt;
            </span>
          );
        case Node.DOCUMENT_TYPE_NODE:
          return <span className="xv-pi">&lt;!DOCTYPE {(node as DocumentType).name}&gt;</span>;
        default:
          return <span className="tv-null">{node.nodeName}</span>;
      }
    },
    [re, currentId],
  );

  const serialize = (n: Node) => new XMLSerializer().serializeToString(n);

  const onContextMenu = (row: TreeRow<Node>, e: MouseEvent) => {
    setSelectedId(row.id);
    const node = row.node;
    openContextMenu(e, [
      { label: "Copy XML", action: () => void copyText(serialize(node)) },
      { label: "Copy text content", action: () => void copyText(node.textContent ?? "") },
      { label: "Copy XPath", disabled: node.nodeType === Node.DOCUMENT_NODE, action: () => void copyText(xpathOf(node)) },
      { label: "", separator: true },
      { label: row.expanded ? "Collapse" : "Expand", disabled: !row.expandable, action: () => expand.toggle(row.id, row.expanded) },
    ]);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
      e.preventDefault();
      searchRef.current?.focus();
      searchRef.current?.select();
    }
  };

  const selectedRow = rows.find((r) => r.id === selectedId);

  return (
    <div className="pv-root" onKeyDown={onKeyDown}>
      <PreviewToolbar info={<>{elementCount.toLocaleString()} elements · {formatBytes(size)}</>}>
        {switcher}
        <span className="pv-sep" />
        <SearchBox
          ref={searchRef}
          value={query}
          onChange={setQuery}
          onNext={next}
          onPrev={prev}
          total={query.trim() && query === debounced ? n : undefined}
          busy={query !== debounced && !!query.trim()}
          current={current}
          capped={search.capped}
          placeholder="Find tags, attributes, text"
          width={200}
        />
        <span className="pv-sep" />
        <ToolbarButton title="Expand all" onClick={() => expand.setDepth(Infinity)}>
          <ChevronsUpDown size={14} />
        </ToolbarButton>
        <ToolbarButton title="Collapse all" onClick={() => expand.setDepth(2)}>
          <ChevronsDownUp size={14} />
        </ToolbarButton>
      </PreviewToolbar>
      <div className="pv-body">
        <ReloadBar active={reloading} />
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
                void copyText(e.shiftKey ? xpathOf(row.node) : serialize(row.node));
                e.preventDefault();
                return true;
              }
              return false;
            }}
          />
          <div className="pv-jtree-status">
            {selectedRow && selectedRow.kind === "node" && selectedRow.node.nodeType !== Node.DOCUMENT_NODE ? (
              <>
                <span className="pv-jtree-path">{xpathOf(selectedRow.node)}</span>
                <button className="pv-text-btn" title="Copy XPath (⇧⌘C)" onClick={() => void copyText(xpathOf(selectedRow.node))}>
                  Copy XPath
                </button>
                <button className="pv-text-btn" title="Copy XML (⌘C)" onClick={() => void copyText(serialize(selectedRow.node))}>
                  <Code size={12} /> Copy XML
                </button>
              </>
            ) : (
              <span className="pv-jtree-path muted">Select a node to see its XPath</span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
