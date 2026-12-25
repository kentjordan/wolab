// POSIX path helpers for absolute paths reported by the backend.

export function basename(p: string): string {
  const trimmed = p.endsWith("/") && p.length > 1 ? p.slice(0, -1) : p;
  return trimmed.slice(trimmed.lastIndexOf("/") + 1);
}

export function dirname(p: string): string {
  const i = p.lastIndexOf("/");
  if (i <= 0) return "/";
  return p.slice(0, i);
}

export function join(...parts: string[]): string {
  return parts
    .filter((p) => p.length > 0)
    .join("/")
    .replace(/\/{2,}/g, "/");
}

export function extname(p: string): string {
  const name = basename(p);
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(i + 1).toLowerCase() : "";
}

export function isInside(root: string, p: string): boolean {
  return p === root || p.startsWith(root.endsWith("/") ? root : root + "/");
}

export function relative(root: string, p: string): string {
  if (p === root) return ".";
  return isInside(root, p) ? p.slice(root.length + (root.endsWith("/") ? 0 : 1)) : p;
}

/** Rewrite `p` if it is `from` or lives under it (used after renames/moves). */
export function rebase(p: string, from: string, to: string): string | null {
  if (p === from) return to;
  if (p.startsWith(from + "/")) return to + p.slice(from.length);
  return null;
}

export function shellQuote(s: string): string {
  return /^[A-Za-z0-9_./+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}
