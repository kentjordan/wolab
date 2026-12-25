// Maps file types to viewers. Viewers are loaded lazily, so heavy renderers
// (PDF, Office documents, data grids) cost nothing until a file needs them.
// To support a new format, add an entry here pointing at a component that
// implements `PreviewProps`.
import { basename, extname } from "../../lib/paths";
import type { PreviewEntry } from "./types";

export const PREVIEWS: PreviewEntry[] = [
  // Data (served by the data service: paging, sorting and profiling happen in Python)
  { id: "table", label: "Table", extensions: ["csv", "tsv", "parquet", "feather", "arrow", "jsonl", "ndjson"], load: () => import("./data/TableViewer"), editable: false, previewByDefault: true },
  { id: "excel", label: "Workbook", extensions: ["xlsx", "xlsm", "xls"], load: () => import("./data/ExcelViewer"), editable: false, previewByDefault: true },
  { id: "database", label: "Database", extensions: ["sqlite", "sqlite3", "db", "duckdb"], load: () => import("./data/DatabaseViewer"), editable: false, previewByDefault: true },
  // Structured text
  { id: "json", label: "JSON", extensions: ["json", "geojson"], load: () => import("./structured/JSONViewer"), editable: true, previewByDefault: false },
  { id: "xml", label: "XML", extensions: ["xml", "plist", "xsd", "xsl", "rss"], load: () => import("./structured/XMLViewer"), editable: true, previewByDefault: false },
  // Documents
  { id: "pdf", label: "PDF", extensions: ["pdf"], load: () => import("./documents/PDFViewer"), editable: false, previewByDefault: true },
  { id: "docx", label: "Document", extensions: ["docx"], load: () => import("./documents/DOCXViewer"), editable: false, previewByDefault: true },
  { id: "pptx", label: "Presentation", extensions: ["pptx"], load: () => import("./documents/PPTXViewer"), editable: false, previewByDefault: true },
  { id: "converted", label: "Document", extensions: ["doc", "rtf", "ppt", "odt", "odp"], load: () => import("./documents/ConvertedViewer"), editable: false, previewByDefault: true },
  { id: "markdown", label: "Markdown", extensions: ["md", "markdown", "mdx"], load: () => import("./documents/MarkdownViewer"), editable: true, previewByDefault: true },
  { id: "html", label: "HTML", extensions: ["html", "htm"], load: () => import("./documents/HTMLViewer"), editable: true, previewByDefault: false },
  // Images & media
  { id: "svg", label: "SVG", extensions: ["svg"], load: () => import("./images/SVGViewer"), editable: true, previewByDefault: true },
  { id: "image", label: "Image", extensions: ["png", "jpg", "jpeg", "gif", "webp", "bmp", "tif", "tiff", "ico", "avif", "heic"], load: () => import("./images/ImageViewer"), editable: false, previewByDefault: true },
  { id: "video", label: "Video", extensions: ["mp4", "m4v", "webm", "mov"], load: () => import("./media/VideoViewer"), editable: false, previewByDefault: true },
  { id: "audio", label: "Audio", extensions: ["mp3", "wav", "ogg", "oga", "m4a", "flac", "aac"], load: () => import("./media/AudioViewer"), editable: false, previewByDefault: true },
  // Text
  { id: "log", label: "Log", extensions: ["log", "out"], load: () => import("./code/LogViewer"), editable: true, previewByDefault: true },
  { id: "config", label: "Formatted", extensions: ["yaml", "yml", "toml"], load: () => import("./code/CodeViewer"), editable: true, previewByDefault: false },
];

const BY_EXT = new Map<string, PreviewEntry>();
for (const entry of PREVIEWS) for (const ext of entry.extensions) BY_EXT.set(ext, entry);

export function findPreview(path: string): PreviewEntry | undefined {
  const name = basename(path).toLowerCase();
  if (name.endsWith(".viz.json")) return undefined; // opened as visualization windows
  return BY_EXT.get(extname(path));
}

export function previewById(id: string | undefined): PreviewEntry | undefined {
  return id ? PREVIEWS.find((p) => p.id === id) : undefined;
}
