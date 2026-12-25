import { useEffect, useState } from "react";
import { openPath, revealItemInDir } from "@tauri-apps/plugin-opener";
import { ipc, type FileStat } from "../../lib/ipc";
import { basename, extname } from "../../lib/paths";
import { formatBytes } from "../../lib/fileKinds";
import { PreviewMessage } from "./PreviewToolbar";

/** Fallback for formats without a viewer: file facts and ways to open it. */
export default function UnsupportedPreview({ path, reason }: { path: string; reason?: string }) {
  const [stat, setStat] = useState<FileStat | null>(null);
  useEffect(() => {
    void ipc.stat(path).then(setStat).catch(() => setStat(null));
  }, [path]);
  const ext = extname(path);
  return (
    <PreviewMessage
      title={reason ?? `No built-in viewer for ${ext ? `.${ext}` : "this"} files`}
      detail={
        <>
          {basename(path)}
          {stat && ` · ${formatBytes(stat.size)} · modified ${new Date(stat.mtimeMs).toLocaleString()}`}
        </>
      }
    >
      <div className="row gap">
        <button className="btn" onClick={() => void openPath(path)}>
          Open with default app
        </button>
        <button className="btn ghost" onClick={() => void revealItemInDir(path)}>
          Reveal in Finder
        </button>
      </div>
    </PreviewMessage>
  );
}
