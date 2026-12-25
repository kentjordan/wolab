// PDF viewer (see PdfView for the implementation).
import type { PreviewProps } from "../types";
import { PdfView } from "./PdfView";

export default function PDFViewer({ path, url }: PreviewProps) {
  // `url` is cache-busted by the file version, so the view reloads (keeping
  // zoom and page) whenever the file changes on disk.
  return <PdfView url={url} path={path} />;
}
