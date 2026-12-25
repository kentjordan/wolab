// PDF.js setup: bundled worker (via Vite), bundled CMaps / standard fonts /
// image-decoder wasm (served as hashed assets), and a range-request loader so
// large PDFs open without reading the whole file first.
//
// The "legacy" build is used because WKWebView may lack the newest JS
// built-ins the modern build relies on (e.g. Map.prototype.getOrInsertComputed).
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import type { PDFDocumentLoadingTask, PDFDocumentProxy } from "pdfjs-dist/legacy/build/pdf.mjs";
import workerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

export { pdfjs };
export type { PDFDocumentProxy };

type UrlLoaders = Record<string, () => Promise<string>>;

const RESOURCES: Record<string, { dir: string; files: UrlLoaders }> = {
  cMapUrl: {
    dir: "/node_modules/pdfjs-dist/cmaps/",
    files: import.meta.glob("/node_modules/pdfjs-dist/cmaps/*.bcmap", { query: "?url", import: "default" }) as UrlLoaders,
  },
  standardFontDataUrl: {
    dir: "/node_modules/pdfjs-dist/standard_fonts/",
    files: import.meta.glob("/node_modules/pdfjs-dist/standard_fonts/*.{pfb,ttf}", { query: "?url", import: "default" }) as UrlLoaders,
  },
  wasmUrl: {
    dir: "/node_modules/pdfjs-dist/wasm/",
    files: import.meta.glob("/node_modules/pdfjs-dist/wasm/*.wasm", { query: "?url", import: "default" }) as UrlLoaders,
  },
};

/** Serves CMaps, standard fonts and wasm decoders requested by the worker. */
class BundledBinaryDataFactory {
  constructor(_options: unknown) {}

  async fetch({ kind, filename }: { kind: string; filename: string }): Promise<Uint8Array> {
    const table = RESOURCES[kind];
    const load = table?.files[`${table.dir}${filename}`];
    if (!load) throw new Error(`PDF resource not bundled: ${filename}`);
    const res = await fetch(await load());
    if (!res.ok) throw new Error(`Unable to load ${filename} (${res.status})`);
    return new Uint8Array(await res.arrayBuffer());
  }
}

const RANGE_CHUNK = 512 * 1024;
const INITIAL_CHUNK = 1000 * 1024; // the asset protocol caps one range response at ~1000 KB

async function fetchRange(url: string, begin: number, end: number, signal?: AbortSignal): Promise<Uint8Array> {
  const out = new Uint8Array(end - begin);
  let got = 0;
  while (begin + got < end) {
    const res = await fetch(url, { headers: { Range: `bytes=${begin + got}-${end - 1}` }, signal });
    if (res.status === 200) {
      // Server ignored the range: slice what we need from the full body.
      const all = new Uint8Array(await res.arrayBuffer());
      return all.subarray(begin, end);
    }
    if (res.status !== 206) throw new Error(`HTTP ${res.status}`);
    const chunk = new Uint8Array(await res.arrayBuffer());
    if (!chunk.length) break;
    out.set(chunk.subarray(0, end - begin - got), got);
    got += chunk.length;
  }
  return got >= end - begin ? out : out.subarray(0, got);
}

class AssetRangeTransport extends pdfjs.PDFDataRangeTransport {
  private url: string;
  private abortController = new AbortController();

  constructor(url: string, length: number, initial: Uint8Array) {
    super(length, initial);
    this.url = url;
  }

  requestDataRange(begin: number, end: number) {
    fetchRange(this.url, begin, end, this.abortController.signal)
      .then((chunk) => this.onDataRange(begin, chunk))
      .catch(() => undefined);
  }

  abort() {
    this.abortController.abort();
  }
}

type Source = { data: Uint8Array } | { range: AssetRangeTransport };

/** Reads the first chunk; small files (or servers without ranges) load whole. */
async function openSource(url: string): Promise<Source> {
  try {
    const res = await fetch(url, { headers: { Range: `bytes=0-${INITIAL_CHUNK - 1}` } });
    if (res.status === 206) {
      const total = Number(/\/(\d+)\s*$/.exec(res.headers.get("content-range") ?? "")?.[1]);
      const first = new Uint8Array(await res.arrayBuffer());
      if (Number.isFinite(total) && total > 0) {
        if (first.length >= total) return { data: first.subarray(0, total) };
        return { range: new AssetRangeTransport(url, total, first) };
      }
    } else if (res.ok) {
      return { data: new Uint8Array(await res.arrayBuffer()) };
    } else if (res.status === 416) {
      return { data: new Uint8Array(0) };
    }
  } catch {
    /* fall back to a plain request */
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(res.status === 403 ? "Access to this file was denied." : `Could not read the file (HTTP ${res.status}).`);
  return { data: new Uint8Array(await res.arrayBuffer()) };
}

export interface OpenedPdf {
  task: PDFDocumentLoadingTask;
}

/**
 * Starts loading a PDF from an asset URL. `onPassword` is called when the
 * document is encrypted (reason 1 = needed, 2 = incorrect).
 */
export async function loadPdf(url: string, password?: string, onPassword?: (reason: number, retry: (pw: string) => void) => void): Promise<PDFDocumentLoadingTask> {
  const source = await openSource(url);
  const task = pdfjs.getDocument({
    ...source,
    password,
    rangeChunkSize: RANGE_CHUNK,
    disableAutoFetch: true,
    disableStream: true,
    useWorkerFetch: false,
    BinaryDataFactory: BundledBinaryDataFactory,
    cMapUrl: "bundled/cmaps/",
    cMapPacked: true,
    standardFontDataUrl: "bundled/standard_fonts/",
    wasmUrl: "bundled/wasm/",
    enableXfa: false,
    disableWorkerRendering: true,
    verbosity: 0,
  });
  if (onPassword) task.onPassword = (retry: (pw: string) => void, reason: number) => onPassword(reason, retry);
  return task;
}

export function isPasswordError(err: unknown): boolean {
  return !!err && typeof err === "object" && (err as { name?: string }).name === "PasswordException";
}

export function pdfErrorMessage(err: unknown): string {
  const name = err && typeof err === "object" ? (err as { name?: string }).name : undefined;
  if (name === "InvalidPDFException") return "This file is not a valid PDF, or it is damaged.";
  if (name === "PasswordException") return "This PDF is password-protected.";
  if (err instanceof Error) return err.message;
  return String(err);
}

/** CSS pixels per PDF point (100% zoom shows the page at its real size). */
export const CSS_UNITS = 96 / 72;
