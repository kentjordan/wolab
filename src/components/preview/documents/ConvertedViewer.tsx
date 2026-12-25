// Legacy and OpenDocument formats (.doc, .rtf, .odt → HTML via textutil;
// .ppt, .odp → PDF via LibreOffice), shown from a converted copy.
import type { PreviewProps } from "../types";
import { extname } from "../../../lib/paths";
import { ConvertedDocument } from "./ConvertedDocument";

export default function ConvertedViewer({ path, version }: PreviewProps) {
  const ext = extname(path);
  const slides = ext === "ppt" || ext === "odp";
  return <ConvertedDocument key={path} path={path} version={version} target={slides ? "pdf" : "html"} label={slides ? "presentation" : "document"} />;
}
