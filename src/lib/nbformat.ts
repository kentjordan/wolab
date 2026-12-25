// Jupyter notebook files (nbformat 4): reading, writing, and what their outputs hold.
import { stripAnsi } from "./ansi";
import { errorMessage } from "./ipc";
import { vizFromMimeOutput, type VizSpec } from "./viz";

export type MimeBundle = Record<string, unknown>;

export type JOutput =
  | { output_type: "stream"; name: string; text: string }
  | { output_type: "display_data"; data: MimeBundle; metadata: Record<string, unknown> }
  | { output_type: "execute_result"; data: MimeBundle; metadata: Record<string, unknown>; execution_count: number | null }
  | { output_type: "error"; ename: string; evalue: string; traceback: string[] };

export type JCellType = "code" | "markdown" | "raw";

export interface JCell {
  /** Stays the same while the notebook is open. */
  id: string;
  /** The cell's id in the file, if that is another one (a script rebuilt the notebook) or none (null). */
  fileId?: string | null;
  type: JCellType;
  source: string;
  outputs: JOutput[];
  executionCount: number | null;
  metadata: Record<string, unknown>;
  attachments?: unknown;
  /** Outputs that no longer count, and the code they came from. Shown until new ones take their place. */
  previous?: { outputs: JOutput[]; source: string };
}

export interface ParsedNotebook {
  cells: JCell[];
  metadata: Record<string, unknown>;
  nbformatMinor: number;
}

const text = (v: unknown): string => (Array.isArray(v) ? v.join("") : typeof v === "string" ? v : v == null ? "" : String(v));

/** JSON mime types hold real JSON values; every other type is text (possibly as a line array). */
const isJsonMime = (mime: string) => mime === "application/json" || (mime.startsWith("application/") && mime.endsWith("+json"));

/** The cell's code is collapsed. */
export const sourceHidden = (cell: JCell) => (cell.metadata.jupyter as { source_hidden?: unknown } | undefined)?.source_hidden === true;

export function newCellId(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 8);
}

export function parseOutput(o: Record<string, unknown>): JOutput | null {
  switch (o.output_type) {
    case "stream":
      return { output_type: "stream", name: String(o.name ?? "stdout"), text: text(o.text) };
    case "display_data":
    case "execute_result": {
      const data: MimeBundle = {};
      for (const [mime, v] of Object.entries((o.data as MimeBundle) ?? {})) {
        data[mime] = !isJsonMime(mime) && Array.isArray(v) ? v.join("") : v;
      }
      const metadata = (o.metadata as Record<string, unknown>) ?? {};
      return o.output_type === "execute_result"
        ? { output_type: "execute_result", data, metadata, execution_count: (o.execution_count as number | null) ?? null }
        : { output_type: "display_data", data, metadata };
    }
    case "error":
      return { output_type: "error", ename: String(o.ename ?? ""), evalue: String(o.evalue ?? ""), traceback: Array.isArray(o.traceback) ? o.traceback.map(String) : [] };
    default:
      return null;
  }
}

/** Why a notebook file can't be read, and where. */
function describeBrokenJson(content: string, err: unknown): string {
  if (/^<{7} |^={7}$|^>{7} /m.test(content)) return "The file contains unresolved Git merge conflicts. Resolve them in the text view, then retry.";
  const at = content.trimEnd();
  const cut = !/[}\]]$/.test(at) || /end of|EOF|unterminated/i.test(errorMessage(err));
  if (cut) return `The file ends too early (after line ${at.split("\n").length}), so part of the notebook is missing. It may have been cut off while it was being saved or copied.`;
  return "The file is not valid notebook JSON. It may have been edited by hand or damaged. Open it as text to look for a missing comma, quote or bracket.";
}

export function parseNotebook(content: string): ParsedNotebook {
  // An empty file (e.g. made with "New File") is a new notebook.
  if (!content.trim()) return parseNotebook(emptyNotebookJson());
  let nb: Record<string, unknown>;
  try {
    nb = JSON.parse(content) as Record<string, unknown>;
  } catch (err) {
    throw new Error(describeBrokenJson(content, err));
  }
  if (!nb || typeof nb !== "object" || !Array.isArray(nb.cells)) throw new Error("This file is not a Jupyter notebook: it has no list of cells.");
  if (typeof nb.nbformat === "number" && nb.nbformat < 4) throw new Error(`nbformat ${nb.nbformat} notebooks are not supported; convert it with \`jupyter nbconvert --to notebook\`.`);
  const seen = new Set<string>();
  const cells = (nb.cells as Record<string, unknown>[]).map((c): JCell => {
    const fileId = typeof c.id === "string" && /^[\w-]{1,64}$/.test(c.id) && !seen.has(c.id) ? c.id : null;
    const id = fileId ?? newCellId();
    seen.add(id);
    const type: JCellType = c.cell_type === "markdown" ? "markdown" : c.cell_type === "raw" ? "raw" : "code";
    return {
      id,
      ...(fileId === null ? { fileId } : {}),
      type,
      source: text(c.source),
      outputs: type === "code" && Array.isArray(c.outputs) ? (c.outputs as Record<string, unknown>[]).map(parseOutput).filter((o): o is JOutput => !!o) : [],
      executionCount: type === "code" ? ((c.execution_count as number | null) ?? null) : null,
      metadata: (c.metadata as Record<string, unknown>) ?? {},
      ...(c.attachments ? { attachments: c.attachments } : {}),
    };
  });
  return { cells, metadata: (nb.metadata as Record<string, unknown>) ?? {}, nbformatMinor: typeof nb.nbformat_minor === "number" ? nb.nbformat_minor : 5 };
}

/** Source as nbformat line array (each line keeps its "\n"). */
function lines(s: string): string[] {
  return s ? s.split(/(?<=\n)/) : [];
}

function serializeOutput(o: JOutput): Record<string, unknown> {
  if (o.output_type === "stream") return { name: o.name, output_type: "stream", text: lines(o.text) };
  if (o.output_type === "error") return { ename: o.ename, evalue: o.evalue, output_type: "error", traceback: o.traceback };
  const data: Record<string, unknown> = {};
  for (const [mime, v] of Object.entries(o.data)) data[mime] = typeof v === "string" && !isJsonMime(mime) && !/^image\/(png|jpeg|gif|webp)/.test(mime) ? lines(v) : v;
  return o.output_type === "execute_result"
    ? { data, execution_count: o.execution_count, metadata: o.metadata ?? {}, output_type: "execute_result" }
    : { data, metadata: o.metadata ?? {}, output_type: "display_data" };
}

export function serializeNotebook(cells: JCell[], metadata: Record<string, unknown>, nbformatMinor: number): string {
  const nb = {
    cells: cells.map((c) =>
      c.type === "code"
        ? { cell_type: "code", execution_count: c.executionCount, id: c.fileId ?? c.id, metadata: c.metadata, outputs: c.outputs.map(serializeOutput), source: lines(c.source) }
        : { ...(c.attachments ? { attachments: c.attachments } : {}), cell_type: c.type, id: c.fileId ?? c.id, metadata: c.metadata, source: lines(c.source) },
    ),
    metadata,
    nbformat: 4,
    nbformat_minor: Math.max(5, nbformatMinor),
  };
  return JSON.stringify(nb, null, 1) + "\n";
}

/** Output as plain text for Claude (no images; tracebacks without colors). */
export function outputText(o: JOutput, max = 2000): string {
  let t: string;
  if (o.output_type === "stream") t = o.text;
  else if (o.output_type === "error") t = stripAnsi(o.traceback.join("\n")) || `${o.ename}: ${o.evalue}`;
  else {
    const d = o.data;
    const kinds = Object.keys(d).filter((m) => m !== "text/plain");
    t = typeof d["text/plain"] === "string" ? (d["text/plain"] as string) : "";
    if (kinds.length) t += `${t ? "\n" : ""}[${kinds.join(", ")}]`;
  }
  return t.length > max ? t.slice(0, max) + "\n… (truncated)" : t;
}

const charts = new WeakMap<MimeBundle, VizSpec | null>();

/** The chart or image an output shows. The same object each time, so that it is drawn only once. */
export function vizOf(data: MimeBundle): VizSpec | null {
  let spec = charts.get(data);
  if (spec === undefined) {
    const mime = bestMime(data);
    spec = mime ? vizFromMimeOutput(mime, data[mime]) : null;
    charts.set(data, spec);
  }
  return spec;
}

/** Charts in a cell's outputs (for live windows). */
export function specsFromOutputs(outputs: JOutput[]): VizSpec[] {
  return outputs.map((o) => ("data" in o ? vizOf(o.data) : null)).filter((s) => s !== null);
}

const MIME_ORDER = [
  "application/vnd.plotly.v1+json",
  "application/vnd.vegalite.v6+json",
  "application/vnd.vegalite.v5+json",
  "application/vnd.vegalite.v4+json",
  "application/vnd.vega.v5+json",
  "text/html",
  "image/svg+xml",
  "image/png",
  "image/jpeg",
  "image/gif",
  "text/markdown",
  "text/latex",
  "application/json",
  "text/plain",
];

export function bestMime(data: MimeBundle): string | null {
  return MIME_ORDER.find((m) => m in data) ?? Object.keys(data)[0] ?? null;
}

/** A new, empty notebook (nbformat 4.5). */
export function emptyNotebookJson(): string {
  return serializeNotebook(
    [{ id: newCellId(), type: "code", source: "", outputs: [], executionCount: null, metadata: {} }],
    {
      kernelspec: { display_name: "Python 3 (ipykernel)", language: "python", name: "python3" },
      language_info: { name: "python" },
    },
    5,
  );
}
