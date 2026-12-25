// What can be added to a message for Claude: files and folders, lines of a
// file, code of a notebook cell, and pictures.
import { ipc } from "./ipc";
import { basename, extname, relative } from "./paths";

/** First and last line, counted from 1. */
export type Lines = [number, number];

export type Attachment =
  | { kind: "file"; path: string; lines?: Lines; folder?: boolean }
  | { kind: "cell"; path: string; cell: string; number: number; lines?: Lines; code: string; language: string }
  /** `path` is the app's own copy, `source` the file it was made from. */
  | { kind: "picture"; path: string; source?: string };

/** Claude Code reads what is mentioned as @path, or as @"path" if it has spaces. */
export const mention = (path: string) => (/\s/.test(path) ? `@"${path}"` : `@${path}`);

const lineRange = ([first, last]: Lines) => (last > first ? `${first}-${last}` : `${first}`);

export function sameAttachment(a: Attachment, b: Attachment): boolean {
  if (a.kind === "picture" || b.kind === "picture") return a.kind === b.kind && a.path === b.path;
  return a.path === b.path && a.lines?.join() === b.lines?.join() && (a.kind === "cell" ? b.kind === "cell" && a.cell === b.cell : b.kind === "file");
}

export function attachmentLabel(a: Attachment): string {
  if (a.kind === "picture") return a.source ? basename(a.source) : "Picture";
  return [basename(a.path), a.kind === "cell" && `cell ${a.number}`, a.lines && `L${lineRange(a.lines)}`].filter(Boolean).join(" ");
}

/** The attachments as text for Claude; it gets pictures as pictures. */
export function attachmentText(attachments: Attachment[], root: string): string {
  const parts = attachments.flatMap((a) => {
    if (a.kind === "picture") return [];
    const path = relative(root, a.path);
    // Claude Code adds the content of the file or of these lines itself.
    if (a.kind === "file") return [`@"${path}${a.lines ? `#L${a.lines.join("-")}` : ""}"`];
    const fence = a.code.includes("```") ? "````" : "```";
    const what = `${a.lines ? `Lines ${lineRange(a.lines)} of cell` : "Cell"} ${a.number} (id ${a.cell}) in ${path}:`;
    return [`${what}\n${fence}${a.language}\n${a.code}\n${fence}`];
  });
  return parts.length ? `Attached:\n${parts.join("\n")}` : "";
}

// ---------------------------------------------------------------------------
// Pictures
// ---------------------------------------------------------------------------

/** By file extension. SVGs are text, which Claude can read as such. */
const PICTURE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  heic: "image/heic",
  heif: "image/heif",
  tif: "image/tiff",
  tiff: "image/tiff",
  bmp: "image/bmp",
  avif: "image/avif",
};

/** A file or folder as an attachment; a picture as one that Claude sees. */
export async function attachmentFor(path: string): Promise<Attachment> {
  const type = PICTURE_TYPES[extname(path)];
  if (!type) return { kind: "file", path, folder: (await ipc.stat(path)).isDir };
  return { kind: "picture", path: await savePicture(new Blob([await ipc.readPicture(path)], { type })), source: path };
}

// The kinds of pictures Claude can read, and up to which size (a conversation
// with many pictures allows no larger ones).
const EXTENSIONS: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };
const MAX_BYTES = 3.7e6;
const MAX_SIDE = 2000;

/** Keep a picture as a file. Returns its path. */
export async function savePicture(picture: Blob): Promise<string> {
  const bitmap = await createImageBitmap(picture);
  const fits = picture.size <= MAX_BYTES && Math.max(bitmap.width, bitmap.height) <= MAX_SIDE;
  const blob = EXTENSIONS[picture.type] && fits ? picture : await redraw(bitmap);
  return ipc.savePicture(new Uint8Array(await blob.arrayBuffer()), EXTENSIONS[blob.type]);
}

/** Other kinds (HEIC, TIFF, …) and large pictures: as PNG, or JPEG if that is still too large. */
async function redraw(bitmap: ImageBitmap): Promise<Blob> {
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  const context = canvas.getContext("2d")!;
  context.imageSmoothingQuality = "high";
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  const encode = (type: string) =>
    new Promise<Blob>((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("It can't be converted."))), type, 0.9));
  const png = await encode("image/png");
  return png.size <= MAX_BYTES ? png : encode("image/jpeg");
}
