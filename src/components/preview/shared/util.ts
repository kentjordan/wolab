// Small helpers shared by the file viewers.
import { convertFileSrc } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { formatBytes } from "../../../lib/fileKinds";
import { extname } from "../../../lib/paths";

export { formatBytes };

/**
 * Asset-protocol URL for a path with `/` kept as real separators, so relative
 * references (`img/a.png`, `../b.css`) resolve correctly against it.
 */
export function assetPathUrl(path: string, trailingSlash = false): string {
  const marker = "/__an_marker__";
  const sample = convertFileSrc(marker);
  const encodedMarker = encodeURIComponent(marker);
  const at = sample.lastIndexOf(encodedMarker);
  const prefix = at >= 0 ? sample.slice(0, at) : sample.replace(/[^/]*$/, "");
  const encoded = path
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  return prefix + encoded + (trailingSlash && !encoded.endsWith("/") ? "/" : "");
}

/** Open http(s)/mailto links in the system browser; anything else is ignored. */
export function openExternal(href: string): boolean {
  try {
    const url = new URL(href);
    if (url.protocol === "http:" || url.protocol === "https:" || url.protocol === "mailto:") {
      void openUrl(url.href);
      return true;
    }
  } catch {
    /* not an absolute URL */
  }
  return false;
}

export function isExternalHref(href: string): boolean {
  return /^(https?:|mailto:)/i.test(href);
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "–";
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = h ? String(m).padStart(2, "0") : String(m);
  return `${h ? `${h}:` : ""}${mm}:${String(sec).padStart(2, "0")}`;
}

export function formatCount(n: number): string {
  return n.toLocaleString();
}

export function plural(n: number, word: string, pluralWord = `${word}s`): string {
  return `${n.toLocaleString()} ${n === 1 ? word : pluralWord}`;
}

/** Upper-case format label from a path's extension ("PNG", "MP4"). */
export function formatLabel(path: string): string {
  const ext = extname(path);
  return ext ? ext.toUpperCase() : "FILE";
}

export function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Case-insensitive matcher for a search box query (whitespace runs match any whitespace). */
export function queryRegExp(query: string, flags = "gi"): RegExp | null {
  const q = query.trim();
  if (!q) return null;
  return new RegExp(q.split(/\s+/).map(escapeRegExp).join("\\s+"), flags);
}

/** True when the event target is a text field (so viewer shortcuts should not fire). */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
}
