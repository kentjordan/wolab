// Shows a document through a converted copy: HTML (macOS textutil) in a
// script-less sandboxed iframe, or PDF (LibreOffice) in the PDF view.
// The original file is never modified; conversions live in the app cache.
import { Suspense, lazy, useEffect, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Maximize, Minimize, ZoomIn, ZoomOut } from "lucide-react";
import { PreviewToolbar, ToolbarButton, ToolbarSeparator } from "../PreviewToolbar";
import { assetUrl } from "../../../lib/fileUrl";
import { errorMessage, ipc } from "../../../lib/ipc";
import { dirname, extname } from "../../../lib/paths";
import { useStore } from "../../../lib/store";
import { uiStore } from "../../../state/ui";
import { useFullscreen } from "../shared/useFullscreen";
import { ErrorState, LoadingState, ReloadBar } from "../shared/ViewerStates";
import { assetPathUrl, clamp } from "../shared/util";
import "../shared/shared.css";
import "./documents.css";

const PdfView = lazy(() => import("./PdfView").then((m) => ({ default: m.PdfView })));

export interface ConvertedDocumentProps {
  path: string;
  version: number;
  target: "html" | "pdf";
  /** Human label ("document", "presentation"). */
  label: string;
  /** Why a conversion is being used (shown if it fails too). */
  note?: string;
}

export function ConvertedDocument({ path, version, target, label, note }: ConvertedDocumentProps) {
  const [converted, setConverted] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setBusy(true);
    ipc
      .convertDocument(path, target)
      .then((out) => {
        if (cancelled) return;
        setConverted(out);
        setError(null);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(errorMessage(err));
      })
      .finally(() => !cancelled && setBusy(false));
    return () => {
      cancelled = true;
    };
  }, [path, version, target]);

  if (!converted) {
    if (error) return <ConversionError path={path} message={error} target={target} note={note} />;
    return (
      <LoadingState
        label={`Converting ${label}…`}
        detail={target === "pdf" ? "Using LibreOffice. The first conversion can take a few seconds." : "Preparing a readable copy."}
      />
    );
  }

  const url = assetUrl(converted, version);
  if (target === "pdf") {
    return (
      <Suspense fallback={<LoadingState label="Loading viewer…" />}>
        <PdfView url={url} path={path} label={label} />
      </Suspense>
    );
  }
  return <ConvertedHtml htmlPath={converted} url={url} path={path} reloading={busy} />;
}

function ConversionError({ path, message, target, note }: { path: string; message: string; target: "html" | "pdf"; note?: string }) {
  const ext = extname(path);
  const needsOffice = /libreoffice|no converter/i.test(message);
  return (
    <ErrorState
      title={needsOffice ? `Install LibreOffice to preview .${ext} files` : `Could not convert this file for preview`}
      detail={`${note ? `${note} ` : ""}${
        needsOffice ? `Previewing it needs LibreOffice to convert the file to ${target.toUpperCase()}. Install it, then reopen this file.` : message
      }`}
      path={path}
    >
      {needsOffice && (
        <button className="btn" onClick={() => void openUrl("https://www.libreoffice.org/download/download-libreoffice/")}>
          Get LibreOffice
        </button>
      )}
    </ErrorState>
  );
}

/** Readable "page" styling injected ahead of the converted document's own CSS. */
function pageCss(dark: boolean, zoom: number) {
  return `
html { background: ${dark ? "#1b1c20" : "#ececea"}; color-scheme: light; zoom: ${zoom}; }
body {
  box-sizing: border-box;
  max-width: 860px;
  min-height: calc(100vh - 48px);
  margin: 24px auto;
  padding: 56px 64px;
  background: #fff;
  color: #1f2328;
  font: 15px/1.6 -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif;
  box-shadow: 0 0 0 1px rgba(0,0,0,.06), 0 2px 12px rgba(0,0,0,.25);
  word-wrap: break-word;
}
img { max-width: 100%; height: auto; }
table { border-collapse: collapse; max-width: 100%; }
td, th { vertical-align: top; }
pre { white-space: pre-wrap; }
@media (max-width: 700px) { body { padding: 28px 24px; margin: 0; box-shadow: none; } }
`;
}

function withPageStyle(html: string, baseHref: string, css: string): string {
  const head = `<base href="${baseHref.replace(/"/g, "%22")}"><style>${css}</style>`;
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (m) => `${m}${head}`);
  if (/<html[^>]*>/i.test(html)) return html.replace(/<html[^>]*>/i, (m) => `${m}<head>${head}</head>`);
  return `<!doctype html><html><head>${head}</head><body>${html}</body></html>`;
}

function ConvertedHtml({ htmlPath, url, path, reloading }: { htmlPath: string; url: string; path: string; reloading: boolean }) {
  const fs = useFullscreen<HTMLDivElement>();
  const theme = useStore(uiStore, (s) => s.theme);
  const [html, setHtml] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);

  useEffect(() => {
    let cancelled = false;
    fetch(url)
      .then((r) => {
        if (!r.ok) throw new Error(`Could not read the converted copy (HTTP ${r.status}).`);
        return r.text();
      })
      .then((t) => !cancelled && (setHtml(t), setError(null)))
      .catch((e) => !cancelled && setError(errorMessage(e)));
    return () => {
      cancelled = true;
    };
  }, [url]);

  if (html === null) {
    if (error) return <ErrorState title="Could not show the converted document" detail={error} path={path} />;
    return <LoadingState />;
  }

  const srcDoc = withPageStyle(html, assetPathUrl(dirname(htmlPath), true), pageCss(theme !== "light", zoom));
  const step = (dir: 1 | -1) => setZoom((z) => clamp(Math.round((z + dir * 0.1) * 10) / 10, 0.5, 2.5));

  return (
    <div ref={fs.ref} className={`pv-root ${fs.className}`}>
      <PreviewToolbar info={`Converted copy · ${extname(path).toUpperCase()}`}>
        <ToolbarButton title="Smaller" onClick={() => step(-1)} disabled={zoom <= 0.5}>
          <ZoomOut size={14} />
        </ToolbarButton>
        <button className="pv-text-btn pv-zoom-label" title="Reset zoom" onClick={() => setZoom(1)}>
          {Math.round(zoom * 100)}%
        </button>
        <ToolbarButton title="Larger" onClick={() => step(1)} disabled={zoom >= 2.5}>
          <ZoomIn size={14} />
        </ToolbarButton>
        <ToolbarSeparator />
        <ToolbarButton title={fs.isFullscreen ? "Exit fullscreen (Esc)" : "Fullscreen"} onClick={fs.toggle} active={fs.isFullscreen}>
          {fs.isFullscreen ? <Minimize size={14} /> : <Maximize size={14} />}
        </ToolbarButton>
      </PreviewToolbar>
      <div className="pv-body">
        <ReloadBar active={reloading} />
        {/* sandbox="" : no scripts, no same-origin access, no navigation of the app. */}
        <iframe className="docv-frame" aria-label="Converted document" sandbox="" srcDoc={srcDoc} />
      </div>
    </div>
  );
}
