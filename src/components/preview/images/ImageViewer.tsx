// Raster image viewer (PNG, JPEG, GIF, WebP, BMP, TIFF, ICO, AVIF, HEIC):
// rendered natively by the webview on a transparency checkerboard, with zoom,
// pan, rotate, fit/actual size and fullscreen.
import { useEffect, useState } from "react";
import type { PreviewProps } from "../types";
import { ipc } from "../../../lib/ipc";
import { basename, extname } from "../../../lib/paths";
import { formatBytes, formatLabel } from "../shared/util";
import { ImageStage } from "./ImageStage";

const FORMAT_NAMES: Record<string, string> = {
  jpg: "JPEG",
  jpeg: "JPEG",
  tif: "TIFF",
  tiff: "TIFF",
  ico: "ICO",
  heic: "HEIC",
};

export default function ImageViewer({ path, url, version }: PreviewProps) {
  const [size, setSize] = useState<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    ipc
      .stat(path)
      .then((s) => !cancelled && setSize(s.size))
      .catch(() => !cancelled && setSize(null));
    return () => {
      cancelled = true;
    };
  }, [path, version]);

  const ext = extname(path);
  const format = FORMAT_NAMES[ext] ?? formatLabel(path);

  return (
    <ImageStage
      src={url}
      alt={basename(path)}
      path={path}
      info={(n) => (
        <>
          {n ? `${n.w.toLocaleString()} × ${n.h.toLocaleString()} px · ` : ""}
          {format}
          {size !== null ? ` · ${formatBytes(size)}` : ""}
        </>
      )}
      errorTitle={`This ${format} image could not be displayed`}
      errorDetail={
        ext === "heic" || ext === "tif" || ext === "tiff" || ext === "avif"
          ? `The system web view could not decode this ${format} file. It may use an unsupported variant or be damaged.`
          : "The file may be damaged or not actually an image."
      }
    />
  );
}
