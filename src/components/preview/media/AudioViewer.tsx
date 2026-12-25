// Audio viewer: native <audio> controls in a card with file details, loop and
// playback speed, and a clear error for unsupported formats.
import { AudioLines, Repeat } from "lucide-react";
import { PreviewToolbar, ToolbarButton } from "../PreviewToolbar";
import type { PreviewProps } from "../types";
import { basename } from "../../../lib/paths";
import { formatBytes, formatDuration, formatLabel } from "../shared/util";
import { RATES, useMediaFile } from "./useMediaFile";
import "../shared/shared.css";
import "./media.css";

export default function AudioViewer({ path, url, version }: PreviewProps) {
  const m = useMediaFile<HTMLAudioElement>(path, url, version, "audio");
  const format = formatLabel(path);
  const details = [m.meta ? formatDuration(m.meta.duration) : null, format, m.size !== null ? formatBytes(m.size) : null].filter(Boolean).join(" · ");

  return (
    <div className="pv-root" onKeyDown={m.onKeyDown}>
      <PreviewToolbar info={details}>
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
      </PreviewToolbar>
      <div className="av-stage" tabIndex={0}>
        <div className="av-card">
          <div className="av-head">
            <div className={`av-art${m.playing ? " playing" : ""}`}>
              <AudioLines size={30} />
            </div>
            <div style={{ minWidth: 0 }}>
              <div className="av-title" title={basename(path)}>
                {basename(path)}
              </div>
              <div className="av-meta">{details}</div>
            </div>
          </div>
          <audio ref={m.ref} key={path} className="av-audio" src={url} controls preload="metadata" loop={m.loop} {...m.handlers} />
          {m.error && <div className="av-error">{m.error}</div>}
        </div>
      </div>
    </div>
  );
}
