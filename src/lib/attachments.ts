// What can be added to a message for Claude: files and folders, lines of a
// file, and code of a notebook cell.
import { ipc } from "./ipc";
import { basename, relative } from "./paths";

/** First and last line, counted from 1. */
export type Lines = [number, number];

export type Attachment =
  | { kind: "file"; path: string; lines?: Lines; folder?: boolean }
  | { kind: "cell"; path: string; cell: string; number: number; lines?: Lines; code: string; language: string };

/** Claude Code reads what is mentioned as @path, or as @"path" if it has spaces. */
export const mention = (path: string) => (/\s/.test(path) ? `@"${path}"` : `@${path}`);

const lineRange = ([first, last]: Lines) => (last > first ? `${first}-${last}` : `${first}`);

export function sameAttachment(a: Attachment, b: Attachment): boolean {
  return a.path === b.path && a.lines?.join() === b.lines?.join() && (a.kind === "cell" ? b.kind === "cell" && a.cell === b.cell : b.kind === "file");
}

export function attachmentLabel(a: Attachment): string {
  return [basename(a.path), a.kind === "cell" && `cell ${a.number}`, a.lines && `L${lineRange(a.lines)}`].filter(Boolean).join(" ");
}

/** The attachments as text for Claude. */
export function attachmentText(attachments: Attachment[], root: string): string {
  const parts = attachments.map((a) => {
    const path = relative(root, a.path);
    // Claude Code adds the content of the file or of these lines itself.
    if (a.kind === "file") return `@"${path}${a.lines ? `#L${a.lines.join("-")}` : ""}"`;
    const fence = a.code.includes("```") ? "````" : "```";
    const what = `${a.lines ? `Lines ${lineRange(a.lines)} of cell` : "Cell"} ${a.number} (id ${a.cell}) in ${path}:`;
    return `${what}\n${fence}${a.language}\n${a.code}\n${fence}`;
  });
  return parts.length ? `Attached:\n${parts.join("\n")}` : "";
}

/** A file or folder as an attachment. */
export async function attachmentFor(path: string): Promise<Attachment> {
  return { kind: "file", path, folder: (await ipc.stat(path)).isDir };
}
