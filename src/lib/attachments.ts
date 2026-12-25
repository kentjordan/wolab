// What can be added to a message for Claude: files and folders.
import { ipc } from "./ipc";
import { basename, relative } from "./paths";

export type Attachment = { kind: "file"; path: string; folder?: boolean };

/** Claude Code reads what is mentioned as @path, or as @"path" if it has spaces. */
export const mention = (path: string) => (/\s/.test(path) ? `@"${path}"` : `@${path}`);

export function sameAttachment(a: Attachment, b: Attachment): boolean {
  return a.path === b.path;
}

export function attachmentLabel(a: Attachment): string {
  return basename(a.path);
}

/** The attachments as text for Claude. */
export function attachmentText(attachments: Attachment[], root: string): string {
  // Claude Code adds the content itself.
  const parts = attachments.map((a) => `@"${relative(root, a.path)}"`);
  return parts.length ? `Attached:\n${parts.join("\n")}` : "";
}

/** A file or folder as an attachment. */
export async function attachmentFor(path: string): Promise<Attachment> {
  return { kind: "file", path, folder: (await ipc.stat(path)).isDir };
}
