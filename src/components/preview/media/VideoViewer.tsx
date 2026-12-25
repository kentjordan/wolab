// Video viewer: native <video> with standard controls, file info, loop and
// speed controls, fullscreen, and a clear error for unsupported codecs.
import { LoaderCircle, Maximize, Minimize, PictureInPicture2, Repeat } from "lucide-react";
import { PreviewToolbar, ToolbarButton, ToolbarSeparator } from "../PreviewToolbar";
import type { PreviewProps } from "../types";
import { basename } from "../../../lib/paths";
import { useFullscreen } from "../shared/useFullscreen";
import { ErrorState } from "../shared/ViewerStates";
import { formatBytes, formatDuration, formatLabel } from "../shared/util";
import { RATES, useMediaFile } from "./useMediaFile";
import "../shared/shared.css";
import "./media.css";

export default function VideoViewer({ path, url, version }: PreviewProps) {
  const fs = useFullscreen<HTMLDivElement>();
  const m = useMediaFile<HTMLVideoElement>(path, url, version, "video");
  const pipSupported = typeof document !== "undefined" && "pictureInPictureEnabled" in document && document.pictureInPictureEnabled;

  const info = (
    <>
      {m.meta && m.meta.width ? `${m.meta.width} × ${m.meta.height} · ` : ""}
      {m.meta ? `${formatDuration(m.meta.duration)} · ` : ""}
      {formatLabel(path)}
      {m.size !== null ? ` · ${formatBytes(m.size)}` : ""}
    </>
  );

  return (
    <div ref={fs.ref} className={`pv-root ${fs.className}`} onKeyDown={m.onKeyDown}>
      <PreviewToolbar info={info}>
        <ToolbarButton title={m.loop ? "Loop: on" : "Loop: off"} onClick={() => m.setLoop(!m.loop)} active={m.loop}>
          <Repeat size={14} />
        </ToolbarButton>
        <select className="pv-select" value={m.rate} onChange={(e) => m.setRate(Number(e.target.value))} title="Playback speed" aria-label="Playback speed">
          {RATES.map((r) => (
            <option key={r} value={r}>
              {r}×
            </option>
          ))}
        </select>
        <ToolbarSeparator />
        {pipSupported && (
          <ToolbarButton
            title="Picture in picture"
            disabled={!m.meta || !!m.error}
            onClick={() => {
              const el = m.ref.current;
              if (!el) return;
              if (document.pictureInPictureElement) void document.exitPictureInPicture().catch(() => undefined);
              else void el.requestPictureInPicture().catch(() => undefined);
            }}
          >
            <PictureInPicture2 size={14} />
          </ToolbarButton>
        )}
        <ToolbarButton title={fs.isFullscreen ? "Exit fullscreen (Esc)" : "Fullscreen"} onClick={fs.toggle} active={fs.isFullscreen}>
          {fs.isFullscreen ? <Minimize size={14} /> : <Maximize size={14} />}
        </ToolbarButton>
      </PreviewToolbar>
      <div className="pv-body">
        <div className="mv-stage" tabIndex={0}>
          <video
            ref={m.ref}
            key={path}
            className="mv-video"
            src={url}
            controls
            playsInline
            preload="metadata"
            loop={m.loop}
            aria-label={basename(path)}
            {...m.handlers}
          />
          {!m.meta && !m.error && <LoaderCircle size={22} className="spin mv-loading" />}
          {m.error && (
            <div className="mv-error">
              <ErrorState title="This video can't be played" detail={m.error} path={path} />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
