// HTML preview in a sandboxed iframe (srcdoc, never allow-same-origin), so the
// page cannot reach the app, its storage or Tauri APIs. Scripts are off by
// default and can be enabled from the toolbar. Relative assets resolve
// against the file's folder; the preview reloads when the file changes.
import { useMemo, useState } from "react";
import { Maximize, Minimize, Monitor, RotateCw, ShieldCheck, ShieldOff, Smartphone, Tablet } from "lucide-react";
import { PreviewToolbar, ToolbarButton, ToolbarSeparator } from "../PreviewToolbar";
import type { PreviewProps } from "../types";
import { dirname } from "../../../lib/paths";
import { useFullscreen } from "../shared/useFullscreen";
import { useKeptState } from "../shared/useKept";
import { useTextFile } from "../shared/useTextFile";
import { ErrorState, LoadingState, ReloadBar } from "../shared/ViewerStates";
import { assetPathUrl, formatBytes } from "../shared/util";
import "../shared/shared.css";
import "./documents.css";

type Device = "desktop" | "tablet" | "mobile";
const DEVICE_WIDTH: Record<Device, number | null> = { desktop: null, tablet: 820, mobile: 390 };

/** Adds a <base> so relative links, styles and images resolve next to the file. */
function withBase(html: string, baseHref: string): string {
  const base = `<base href="${baseHref.replace(/"/g, "%22")}">`;
  if (/<head(\s[^>]*)?>/i.test(html)) return html.replace(/<head(\s[^>]*)?>/i, (m) => `${m}${base}`);
  if (/<html(\s[^>]*)?>/i.test(html)) return html.replace(/<html(\s[^>]*)?>/i, (m) => `${m}<head>${base}</head>`);
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  if (doctype) return `${doctype[0]}${base}${html.slice(doctype[0].length)}`;
  return `${base}${html}`;
}

export default function HTMLViewer({ path, version }: PreviewProps) {
  const file = useTextFile(path, version);
  const fs = useFullscreen<HTMLDivElement>();
  const [scripts, setScripts] = useKeptState(path, "scripts", false);
  const [device, setDevice] = useKeptState<Device>(path, "device", "desktop");
  const [reloadKey, setReloadKey] = useState(0);
  const srcDoc = useMemo(() => (file.text == null ? null : withBase(file.text, assetPathUrl(dirname(path), true))), [file.text, path]);

  if (srcDoc == null) {
    if (file.error) return <ErrorState title="Could not open this file" detail={file.error} path={path} />;
    return <LoadingState />;
  }

  const width = DEVICE_WIDTH[device];
  return (
    <div ref={fs.ref} className={`pv-root ${fs.className}`}>
      <PreviewToolbar info={<>{scripts ? "Scripts enabled (sandboxed)" : "Scripts disabled"} · {formatBytes(file.size)}</>}>
        <button
          className={`pv-text-btn${scripts ? " warn-on" : ""}`}
          aria-pressed={scripts}
          title={
            scripts
              ? "Scripts are running in an isolated sandbox (no access to the app or your files). Click to disable."
              : "Allow the page's scripts to run in an isolated sandbox"
          }
          onClick={() => setScripts((s) => !s)}
        >
          {scripts ? <ShieldOff size={13} /> : <ShieldCheck size={13} />}
          {scripts ? "Scripts on" : "Scripts off"}
        </button>
        <ToolbarButton title="Reload preview" onClick={() => setReloadKey((k) => k + 1)}>
          <RotateCw size={14} />
        </ToolbarButton>
        <ToolbarSeparator />
        <ToolbarButton title="Full width" onClick={() => setDevice("desktop")} active={device === "desktop"}>
          <Monitor size={14} />
        </ToolbarButton>
        <ToolbarButton title="Tablet width (820px)" onClick={() => setDevice("tablet")} active={device === "tablet"}>
          <Tablet size={14} />
        </ToolbarButton>
        <ToolbarButton title="Phone width (390px)" onClick={() => setDevice("mobile")} active={device === "mobile"}>
          <Smartphone size={14} />
        </ToolbarButton>
        <ToolbarSeparator />
        <ToolbarButton title={fs.isFullscreen ? "Exit fullscreen (Esc)" : "Fullscreen"} onClick={fs.toggle} active={fs.isFullscreen}>
          {fs.isFullscreen ? <Minimize size={14} /> : <Maximize size={14} />}
        </ToolbarButton>
      </PreviewToolbar>
      <div className={`pv-body htmlv-body${width ? " framed" : ""}`}>
        <ReloadBar active={file.loading} />
        <iframe
          key={`${reloadKey}:${scripts ? 1 : 0}`}
          className="htmlv-frame"
          style={width ? { width, flex: "0 0 auto" } : undefined}
          aria-label="HTML preview"
          // Never add allow-same-origin: the page must stay isolated from the app.
          sandbox={scripts ? "allow-scripts" : ""}
          referrerPolicy="no-referrer"
          srcDoc={srcDoc}
        />
      </div>
    </div>
  );
}
