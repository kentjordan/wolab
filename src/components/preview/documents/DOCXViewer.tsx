// Word (.docx) viewer using docx-preview. The document is rendered inside a
// shadow root so its generated styles cannot leak into the app (and app styles
// cannot distort it). Embedded HTML chunks are disabled, links open in the
// system browser, and the view supports zoom, fit width and fullscreen.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { renderAsync } from "docx-preview";
import { Maximize, Minimize, ZoomIn, ZoomOut } from "lucide-react";
import { PreviewToolbar, ToolbarButton, ToolbarSeparator } from "../PreviewToolbar";
import type { PreviewProps } from "../types";
import { useFullscreen } from "../shared/useFullscreen";
import { useKeptRef, useKeptState } from "../shared/useKept";
import { ErrorState, LoadingState, ReloadBar } from "../shared/ViewerStates";
import { clamp, formatBytes, isExternalHref, openExternal } from "../shared/util";
import "../shared/shared.css";
import "./documents.css";

const ZOOM_PRESETS = [0.5, 0.75, 1, 1.25, 1.5, 2];
const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
const GUTTER = 48;

/** Styles inside the shadow root (the host page's styles do not apply there). */
const SHADOW_CSS = `
:host {
  display: block;
  color: #000;
  color-scheme: light;
  font-family: Aptos, Calibri, Carlito, "Helvetica Neue", Arial, sans-serif;
  font-size: 11pt;
  line-height: normal;
  cursor: text;
  user-select: text;
  -webkit-user-select: text;
}
.docx-wrapper {
  background: transparent !important;
  padding: 24px 24px 4px !important;
  display: flex;
  flex-flow: column;
  align-items: center;
}
.docx-wrapper > section.docx {
  box-shadow: 0 0 0 1px rgba(0,0,0,.08), 0 2px 10px rgba(0,0,0,.28) !important;
  margin-bottom: 24px !important;
  flex-shrink: 0;
}
a { cursor: pointer; }
::selection { background: rgba(0, 90, 255, .25); }
img { max-width: none; }
`;

type Zoom = { mode: "width" | "custom"; value: number };

export default function DOCXViewer({ path, url }: PreviewProps) {
  const fs = useFullscreen<HTMLDivElement>();
  const scrollRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [reloading, setReloading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pages, setPages] = useState(0);
  const [size, setSize] = useState<number | null>(null);
  const [pageWidth, setPageWidth] = useState(816);
  const [boxW, setBoxW] = useState(0);
  const [zoom, setZoom] = useKeptState<Zoom>(path, "zoom", { mode: "width", value: 1 });
  /** Position as a part of the whole height. */
  const place = useKeptRef(path, "place", 0);

  // Render (and re-render when the file changes, keeping the scroll position).
  useEffect(() => {
    let cancelled = false;
    const host = hostRef.current;
    if (!host) return;
    setReloading(true);
    (async () => {
      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error(res.status === 403 ? "Access to this file was denied." : `Could not read the file (HTTP ${res.status}).`);
        const buf = await res.arrayBuffer();
        if (cancelled) return;
        setSize(buf.byteLength);
        const styleEl = document.createElement("div");
        const bodyEl = document.createElement("div");
        await renderAsync(buf, bodyEl, styleEl, {
          className: "docx",
          inWrapper: true,
          hideWrapperOnPrint: false,
          ignoreWidth: false,
          ignoreHeight: false,
          ignoreFonts: false,
          breakPages: true,
          ignoreLastRenderedPageBreak: true,
          experimental: false,
          trimXmlDeclaration: true,
          useBase64URL: false,
          renderHeaders: true,
          renderFooters: true,
          renderFootnotes: true,
          renderEndnotes: true,
          renderComments: false,
          renderChanges: false,
          // Embedded HTML ("altChunk") would be rendered in an unsandboxed iframe.
          renderAltChunks: false,
          debug: false,
        });
        if (cancelled) return;
        const shadow = host.shadowRoot ?? host.attachShadow({ mode: "open" });
        const scroller = scrollRef.current;
        const ratio = !shadow.hasChildNodes() ? place.current : scroller ? scroller.scrollTop / scroller.scrollHeight : 0;
        const base = document.createElement("style");
        base.textContent = SHADOW_CSS;
        // Free blob URLs of the previous render's images.
        for (const img of Array.from(shadow.querySelectorAll("img"))) if (img.src.startsWith("blob:")) URL.revokeObjectURL(img.src);
        shadow.replaceChildren(styleEl, base, bodyEl);
        const sections = bodyEl.querySelectorAll("section.docx");
        setPages(sections.length);
        const first = sections[0] as HTMLElement | undefined;
        if (first) setPageWidth(first.offsetWidth || 816);
        setStatus("ready");
        setError(null);
        if (scroller && ratio > 0) requestAnimationFrame(() => (scroller.scrollTop = ratio * scroller.scrollHeight));
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
        setStatus((s) => (s === "ready" ? s : "error"));
      } finally {
        if (!cancelled) setReloading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [url, place]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    const host = hostRef.current;
    return () => {
      if (el && host?.shadowRoot?.hasChildNodes()) place.current = el.scrollTop / el.scrollHeight;
    };
  }, [place]);

  // Links: external ones open in the browser; bookmarks scroll inside the document.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const onClick = (e: MouseEvent) => {
      const a = (e.composedPath().find((n) => n instanceof HTMLAnchorElement) ?? null) as HTMLAnchorElement | null;
      if (!a) return;
      e.preventDefault();
      const href = a.getAttribute("href") ?? "";
      if (href.startsWith("#")) {
        const id = decodeURIComponent(href.slice(1));
        const root = host.shadowRoot;
        const target = root?.getElementById(id) ?? root?.querySelector(`[name="${CSS.escape(id)}"]`);
        const scroller = scrollRef.current;
        if (target && scroller) {
          const r = target.getBoundingClientRect();
          const c = scroller.getBoundingClientRect();
          scroller.scrollTop += r.top - c.top - 24;
        }
      } else if (isExternalHref(href)) {
        openExternal(href);
      }
    };
    // Middle-click would otherwise try to open the link in a new window.
    const onAuxClick = (e: MouseEvent) => {
      if (e.composedPath().some((n) => n instanceof HTMLAnchorElement)) e.preventDefault();
    };
    host.addEventListener("click", onClick);
    host.addEventListener("auxclick", onAuxClick);
    return () => {
      host.removeEventListener("click", onClick);
      host.removeEventListener("auxclick", onAuxClick);
    };
  }, []);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setBoxW(el.clientWidth));
    ro.observe(el);
    setBoxW(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const fitWidth = boxW > 0 ? clamp((boxW - GUTTER) / pageWidth, 0.25, 1.5) : 1;
  const scale = zoom.mode === "width" ? Math.min(1, fitWidth) : zoom.value;

  const setScale = useCallback((value: number) => {
    const el = scrollRef.current;
    const ratio = el && el.scrollHeight > 0 ? el.scrollTop / el.scrollHeight : 0;
    setZoom({ mode: "custom", value: clamp(value, 0.25, 3) });
    if (el) requestAnimationFrame(() => (el.scrollTop = ratio * el.scrollHeight));
  }, [setZoom]);

  const zoomBy = (dir: 1 | -1) => {
    const next = dir > 0 ? ZOOM_STEPS.find((z) => z > scale + 0.001) : [...ZOOM_STEPS].reverse().find((z) => z < scale - 0.001);
    setScale(next ?? scale);
  };

  // ⌘/ctrl + wheel zoom.
  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      const d = clamp(e.deltaY, -60, 60);
      setScale(scaleRef.current * Math.exp(-d * 0.01));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [setScale]);

  const onKeyDown = (e: KeyboardEvent) => {
    const mod = e.metaKey || e.ctrlKey;
    if (!mod) return;
    if (e.key === "=" || e.key === "+") zoomBy(1);
    else if (e.key === "-") zoomBy(-1);
    else if (e.key === "0") setZoom({ mode: "width", value: 1 });
    else return;
    e.preventDefault();
  };

  const pct = `${Math.round(scale * 100)}%`;
  const selectValue = zoom.mode === "width" ? "width" : ZOOM_PRESETS.includes(zoom.value) ? String(zoom.value) : "custom";

  return (
    <div ref={fs.ref} className={`pv-root ${fs.className}`} onKeyDown={onKeyDown}>
      <PreviewToolbar
        info={
          status === "ready" ? (
            <>
              {pages > 0 ? `${pages} ${pages === 1 ? "page" : "pages"} · ` : ""}
              {size !== null ? formatBytes(size) : ""}
            </>
          ) : undefined
        }
      >
        <ToolbarButton title="Zoom out (⌘−)" onClick={() => zoomBy(-1)} disabled={status !== "ready"}>
          <ZoomOut size={14} />
        </ToolbarButton>
        <select
          className="pv-select"
          value={selectValue}
          aria-label="Zoom"
          title="Zoom"
          disabled={status !== "ready"}
          onChange={(e) => {
            const v = e.target.value;
            if (v === "width") setZoom({ mode: "width", value: 1 });
            else if (v !== "custom") setScale(Number(v));
          }}
        >
          <option value="width">{zoom.mode === "width" ? `Fit width (${pct})` : "Fit width"}</option>
          {selectValue === "custom" && <option value="custom">{pct}</option>}
          {ZOOM_PRESETS.map((z) => (
            <option key={z} value={String(z)}>
              {Math.round(z * 100)}%
            </option>
          ))}
        </select>
        <ToolbarButton title="Zoom in (⌘+)" onClick={() => zoomBy(1)} disabled={status !== "ready"}>
          <ZoomIn size={14} />
        </ToolbarButton>
        <ToolbarSeparator />
        <ToolbarButton title={fs.isFullscreen ? "Exit fullscreen (Esc)" : "Fullscreen"} onClick={fs.toggle} active={fs.isFullscreen}>
          {fs.isFullscreen ? <Minimize size={14} /> : <Maximize size={14} />}
        </ToolbarButton>
      </PreviewToolbar>
      {error && status === "ready" && (
        <div className="pv-banner warning">
          <span className="pv-banner-text">Could not reload the document: {error}</span>
        </div>
      )}
      <div className="pv-body">
        <ReloadBar active={reloading && status === "ready"} />
        <div ref={scrollRef} className="docv-scroll" tabIndex={0}>
          <div ref={hostRef} className="docv-host" style={{ zoom: scale }} />
        </div>
        {status === "loading" && (
          <div className="docv-overlay">
            <LoadingState label="Rendering document…" />
          </div>
        )}
        {status === "error" && (
          <div className="docv-overlay">
            <ErrorState title="Could not render this document" detail={error} path={path} />
          </div>
        )}
      </div>
    </div>
  );
}
