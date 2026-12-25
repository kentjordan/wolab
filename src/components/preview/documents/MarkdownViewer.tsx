// Markdown viewer: GitHub-flavored Markdown with readable typography,
// syntax-highlighted code blocks, tables, task lists and front matter.
// Relative images resolve against the file's folder; links open externally
// (web) or in the editor (project files). Raw HTML blocks are sanitized with
// DOMPurify (no scripts, styles, forms or embeds) before being shown.
import { createContext, memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import DOMPurify from "dompurify";
import type { Root, RootContent, Parent } from "mdast";
import { Check, Copy, Maximize, Minimize, ZoomIn, ZoomOut } from "lucide-react";
import { PreviewToolbar, ToolbarButton, ToolbarSeparator } from "../PreviewToolbar";
import type { PreviewProps } from "../types";
import { monaco } from "../../../lib/monaco";
import { dirname, isInside, join } from "../../../lib/paths";
import { projectStore } from "../../../state/project";
import { openProjectPath } from "../../common/openPath";
import { useFullscreen } from "../shared/useFullscreen";
import { useKeptRef, useKeptState } from "../shared/useKept";
import { useTextFile } from "../shared/useTextFile";
import { ErrorState, LoadingState, ReloadBar } from "../shared/ViewerStates";
import { assetPathUrl, clamp, copyText, formatBytes, isExternalHref, openExternal } from "../shared/util";
import "../shared/shared.css";
import "./documents.css";

// ---------------------------------------------------------------- paths --

function normalize(p: string): string {
  const out: string[] = [];
  for (const seg of p.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") out.pop();
    else out.push(seg);
  }
  return `/${out.join("/")}`;
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Absolute file path for a relative reference in the Markdown file. */
function resolveLocal(ref: string, dir: string): string {
  const clean = safeDecode(ref.split(/[?#]/)[0]);
  if (clean.startsWith("/")) {
    const root = projectStore.get().root;
    // Repository-style absolute links ("/docs/a.png") are relative to the project.
    return normalize(root && !isInside(root, clean) ? join(root, clean) : clean);
  }
  return normalize(join(dir, clean));
}

function resolveImage(src: string | undefined, dir: string): string | undefined {
  if (!src) return undefined;
  const s = src.trim();
  if (/^(https?:|data:image\/(png|jpe?g|gif|webp|avif|bmp|svg\+xml);)/i.test(s)) return s;
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) || s.startsWith("//")) return undefined;
  return assetPathUrl(resolveLocal(s, dir));
}

function slugify(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

function nodeText(node: ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join("");
  if (typeof node === "object" && "props" in node) return nodeText((node.props as { children?: ReactNode }).children);
  return "";
}

// ------------------------------------------------------- sanitized HTML --

const purify = DOMPurify(window);
let purifyDir = "";
purify.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName === "IMG") {
    const src = resolveImage(node.getAttribute("src") ?? undefined, purifyDir);
    if (src) node.setAttribute("src", src);
    else node.removeAttribute("src");
    node.removeAttribute("srcset");
  }
  if (node.tagName === "A") node.removeAttribute("target");
});

const HTML_CONFIG = {
  FORBID_TAGS: ["style", "form", "input", "button", "textarea", "select", "option", "iframe", "frame", "object", "embed", "link", "meta", "base", "svg", "math", "video", "audio", "source", "track", "dialog", "template"],
  FORBID_ATTR: ["style", "class", "id", "name", "srcset", "formaction", "background", "ping"],
  ALLOW_DATA_ATTR: false,
};

function sanitizeHtml(html: string, dir: string): string {
  purifyDir = dir;
  return purify.sanitize(html, HTML_CONFIG) as string;
}

/**
 * remark plugin: keeps raw HTML (normally dropped) as custom elements that our
 * components render after sanitizing. Block HTML renders as-is (sanitized);
 * inline HTML keeps only self-contained tags such as <br> and <img>.
 */
function remarkRawHtml() {
  return (tree: Root) => {
    const visit = (parent: Parent) => {
      for (const child of parent.children as RootContent[]) {
        if (child.type === "html") {
          const inline = parent.type === "paragraph" || parent.type === "heading" || parent.type === "tableCell" || parent.type === "emphasis" || parent.type === "strong" || parent.type === "link";
          const node = child as unknown as { type: string; data?: Record<string, unknown>; value: string };
          node.type = "rawHtml";
          node.data = { hName: inline ? "md-html-inline" : "md-html", hProperties: { dataHtml: node.value }, hChildren: [] };
        } else if ("children" in child) {
          visit(child as Parent);
        }
      }
    };
    visit(tree);
  };
}

// --------------------------------------------------------------- context --

const DirContext = createContext("/");

function HtmlBlock(props: Record<string, unknown>) {
  const dir = useContext(DirContext);
  const html = String(props["data-html"] ?? props.dataHtml ?? "");
  const clean = useMemo(() => sanitizeHtml(html, dir), [html, dir]);
  return <div className="mdv-html" dangerouslySetInnerHTML={{ __html: clean }} />;
}

const INLINE_OK = /^<(br|img|hr|wbr)\b[^>]*\/?>$/i;

function HtmlInline(props: Record<string, unknown>) {
  const dir = useContext(DirContext);
  const html = String(props["data-html"] ?? props.dataHtml ?? "").trim();
  const clean = useMemo(() => (INLINE_OK.test(html) ? sanitizeHtml(html, dir) : ""), [html, dir]);
  return clean ? <span dangerouslySetInnerHTML={{ __html: clean }} /> : null;
}

// ------------------------------------------------------------ code blocks --

let languageMap: Map<string, string> | null = null;

function monacoLanguage(lang: string | undefined): string | null {
  if (!lang) return null;
  if (!languageMap) {
    languageMap = new Map();
    for (const l of monaco.languages.getLanguages()) {
      languageMap.set(l.id.toLowerCase(), l.id);
      for (const a of l.aliases ?? []) languageMap.set(a.toLowerCase(), l.id);
      for (const e of l.extensions ?? []) languageMap.set(e.replace(/^\./, "").toLowerCase(), l.id);
    }
    languageMap.set("sh", "shell");
    languageMap.set("bash", "shell");
    languageMap.set("zsh", "shell");
    languageMap.set("console", "shell");
    languageMap.set("toml", "ini");
    languageMap.set("jsonc", "json");
    languageMap.set("py", "python");
  }
  return languageMap.get(lang.toLowerCase()) ?? null;
}

const CodeBlock = memo(function CodeBlock({ code, lang }: { code: string; lang?: string }) {
  const [html, setHtml] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    const id = monacoLanguage(lang);
    if (!id || code.length > 200_000) {
      setHtml(null);
      return;
    }
    let cancelled = false;
    monaco.editor
      .colorize(code, id, { tabSize: 4 })
      .then((out) => {
        if (!cancelled) setHtml(purify.sanitize(out, { ALLOWED_TAGS: ["span", "br", "div"], ALLOWED_ATTR: ["class"] }) as string);
      })
      .catch(() => !cancelled && setHtml(null));
    return () => {
      cancelled = true;
    };
  }, [code, lang]);
  return (
    <div className="mdv-code">
      <div className="mdv-code-head">
        <span>{lang ?? "text"}</span>
        <button
          className="icon-btn small"
          title="Copy code"
          onClick={() => {
            void copyText(code);
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1200);
          }}
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
        </button>
      </div>
      {html !== null ? (
        <pre className="mdv-pre monaco-colorized">
          <code dangerouslySetInnerHTML={{ __html: html }} />
        </pre>
      ) : (
        <pre className="mdv-pre">
          <code>{code}</code>
        </pre>
      )}
    </div>
  );
});

function Heading({ level, children }: { level: 1 | 2 | 3 | 4 | 5 | 6; children?: ReactNode }) {
  const id = slugify(nodeText(children));
  const Tag = `h${level}` as const;
  return (
    <Tag id={id || undefined}>
      {children}
      {id && (
        <a className="mdv-anchor" href={`#${id}`} aria-label="Link to this section">
          #
        </a>
      )}
    </Tag>
  );
}

function Img({ src, alt, title }: { src?: string | Blob; alt?: string; title?: string }) {
  const dir = useContext(DirContext);
  const resolved = typeof src === "string" ? resolveImage(src, dir) : undefined;
  const [failed, setFailed] = useState<string | null>(null);
  if (!resolved || failed === resolved) return <span className="mdv-img-missing">[{alt || "image"}]</span>;
  return <img src={resolved} alt={alt ?? ""} title={title} loading="lazy" onError={() => setFailed(resolved)} />;
}

const components = {
  h1: ({ children }) => <Heading level={1}>{children}</Heading>,
  h2: ({ children }) => <Heading level={2}>{children}</Heading>,
  h3: ({ children }) => <Heading level={3}>{children}</Heading>,
  h4: ({ children }) => <Heading level={4}>{children}</Heading>,
  h5: ({ children }) => <Heading level={5}>{children}</Heading>,
  h6: ({ children }) => <Heading level={6}>{children}</Heading>,
  img: ({ src, alt, title }) => <Img src={src} alt={alt} title={title} />,
  a: ({ href, title, children }) => (
    <a href={href} title={title ?? (href && isExternalHref(href) ? href : undefined)}>
      {children}
    </a>
  ),
  pre: ({ children }) => <>{children}</>,
  code: ({ className, children }) => {
    const lang = /language-([\w+#.-]+)/.exec(className ?? "")?.[1];
    const text = String(children ?? "");
    if (lang || text.includes("\n")) return <CodeBlock code={text.replace(/\n$/, "")} lang={lang} />;
    return <code>{children}</code>;
  },
  table: ({ children }) => (
    <div className="mdv-table-wrap">
      <table>{children}</table>
    </div>
  ),
  input: ({ type, checked }) => (type === "checkbox" ? <input type="checkbox" checked={!!checked} readOnly disabled /> : null),
  "md-html": HtmlBlock,
  "md-html-inline": HtmlInline,
} as Components;

const FRONT_MATTER = /^(?:\uFEFF)?---\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)\r?\n?/;

const MarkdownBody = memo(function MarkdownBody({ text }: { text: string }) {
  const fm = FRONT_MATTER.exec(text);
  const body = fm ? text.slice(fm[0].length) : text;
  return (
    <>
      {fm && (
        <details className="mdv-frontmatter">
          <summary>Front matter</summary>
          <CodeBlock code={fm[1]} lang="yaml" />
        </details>
      )}
      <ReactMarkdown remarkPlugins={[remarkGfm, remarkRawHtml]} components={components}>
        {body}
      </ReactMarkdown>
    </>
  );
});

// ----------------------------------------------------------------- viewer --

export default function MarkdownViewer({ path, version }: PreviewProps) {
  const file = useTextFile(path, version);
  const fs = useFullscreen<HTMLDivElement>();
  const scrollRef = useRef<HTMLDivElement>(null);
  const [fontScale, setFontScale] = useKeptState(path, "fontScale", 1);
  const place = useKeptRef<{ block: number; below: number } | null>(path, "place", null);
  const dir = dirname(path);

  // Back where the tab was left: so far below a block, as pictures above may
  // have no height yet.
  const ready = file.text != null;
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const blocks = el?.firstElementChild?.children as HTMLCollectionOf<HTMLElement> | undefined;
    if (!el || !blocks) return;
    const block = place.current && blocks[place.current.block];
    if (block) el.scrollTop = block.offsetTop + place.current!.below;
    return () => {
      const i = Array.from(blocks).findIndex((b) => b.offsetTop + b.offsetHeight > el.scrollTop);
      if (i >= 0) place.current = { block: i, below: el.scrollTop - blocks[i].offsetTop };
    };
  }, [ready, place]);

  const words = useMemo(() => (file.text ? (file.text.match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu)?.length ?? 0) : 0), [file.text]);

  const onClick = (e: MouseEvent) => {
    const a = (e.target as Element).closest?.("a");
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute("href");
    if (!href) return;
    if (href.startsWith("#")) {
      const id = safeDecode(href.slice(1));
      const root = scrollRef.current;
      const target = root?.querySelector<HTMLElement>(`[id="${CSS.escape(id)}"]`) ?? root?.querySelector<HTMLElement>(`[id="${CSS.escape(slugify(id))}"]`);
      if (root && target) {
        const r = target.getBoundingClientRect();
        const c = root.getBoundingClientRect();
        root.scrollTo({ top: root.scrollTop + r.top - c.top - 12, behavior: "smooth" });
      }
      return;
    }
    if (isExternalHref(href)) {
      openExternal(href);
      return;
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return; // other schemes are ignored
    void openProjectPath(resolveLocal(href, dir));
  };

  if (file.text == null) {
    if (file.error) return <ErrorState title="Could not open this file" detail={file.error} path={path} />;
    return <LoadingState />;
  }

  return (
    <div ref={fs.ref} className={`pv-root ${fs.className}`}>
      <PreviewToolbar
        info={
          <>
            {words.toLocaleString()} words · {Math.max(1, Math.round(words / 230))} min read · {formatBytes(file.size)}
          </>
        }
      >
        <ToolbarButton title="Smaller text" onClick={() => setFontScale((s) => clamp(Math.round((s - 0.1) * 10) / 10, 0.7, 1.8))} disabled={fontScale <= 0.7}>
          <ZoomOut size={14} />
        </ToolbarButton>
        <button className="pv-text-btn pv-zoom-label" title="Reset text size" onClick={() => setFontScale(1)}>
          {Math.round(fontScale * 100)}%
        </button>
        <ToolbarButton title="Larger text" onClick={() => setFontScale((s) => clamp(Math.round((s + 0.1) * 10) / 10, 0.7, 1.8))} disabled={fontScale >= 1.8}>
          <ZoomIn size={14} />
        </ToolbarButton>
        <ToolbarSeparator />
        <ToolbarButton title={fs.isFullscreen ? "Exit fullscreen (Esc)" : "Reading mode (fullscreen)"} onClick={fs.toggle} active={fs.isFullscreen}>
          {fs.isFullscreen ? <Minimize size={14} /> : <Maximize size={14} />}
        </ToolbarButton>
      </PreviewToolbar>
      <div className="pv-body">
        <ReloadBar active={file.loading} />
        <div
          ref={scrollRef}
          className="mdv-scroll"
          tabIndex={0}
          onClick={onClick}
          onAuxClick={(e) => (e.target as Element).closest?.("a") && e.preventDefault()}
        >
          <DirContext.Provider value={dir}>
            <article className="mdv-body" style={{ fontSize: `${15 * fontScale}px` }}>
              {file.text.trim() ? <MarkdownBody text={file.text} /> : <p className="muted">This file is empty.</p>}
            </article>
          </DirContext.Provider>
        </div>
      </div>
    </div>
  );
}
