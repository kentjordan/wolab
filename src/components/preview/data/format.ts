// Formatting helpers shared by the data viewers (grid cells, stats, charts).
import type { Cell, ColumnInfo, ColumnKind } from "../../../lib/dataApi";

export function formatBytes(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return i === 0 ? `${v} B` : `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}

/** Integer with thousands separators. */
export function fmtInt(n: number | null | undefined): string {
  return n == null || !Number.isFinite(n) ? "—" : Math.round(n).toLocaleString("en-US");
}

/** A statistic: readable precision, separators, scientific notation for extremes. */
export function fmtNum(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—";
  const abs = Math.abs(n);
  if (abs !== 0 && (abs >= 1e15 || abs < 1e-4)) return n.toExponential(3);
  if (Number.isInteger(n)) return n.toLocaleString("en-US");
  const digits = abs >= 1000 ? 2 : abs >= 1 ? 3 : 4;
  return n.toLocaleString("en-US", { maximumFractionDigits: digits });
}

/** Compact axis label: 1.2k, 3.4M. */
export function fmtCompact(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 1e12) return `${trimZeros((n / 1e12).toFixed(1))}T`;
  if (abs >= 1e9) return `${trimZeros((n / 1e9).toFixed(1))}B`;
  if (abs >= 1e6) return `${trimZeros((n / 1e6).toFixed(1))}M`;
  if (abs >= 1e4) return `${trimZeros((n / 1e3).toFixed(1))}k`;
  if (abs !== 0 && abs < 1e-3) return n.toExponential(1);
  if (Number.isInteger(n)) return String(n);
  return String(parseFloat(n.toPrecision(4)));
}

function trimZeros(s: string): string {
  return s.includes(".") ? s.replace(/\.?0+$/, "") : s;
}

export function fmtPct(p: number | null | undefined, digits = 1): string {
  if (p == null || !Number.isFinite(p)) return "—";
  if (p > 0 && p < 0.1) return "<0.1%";
  if (p < 100 && p > 99.9) return ">99.9%";
  return `${trimZeros(p.toFixed(digits))}%`;
}

const ISO_DT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

/** Display text for a grid cell (null is rendered separately). */
export function cellText(v: Cell | undefined, kind: ColumnKind): string {
  if (v == null) return "";
  if (typeof v === "number") {
    if (Number.isInteger(v)) return String(v);
    return String(parseFloat(v.toPrecision(12)));
  }
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "string") {
    if ((kind === "datetime" || kind === "other") && ISO_DT.test(v)) return v.replace("T", " ");
    return v;
  }
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

/** Raw value for clipboard TSV (no tabs or newlines inside a field). */
export function copyText(v: Cell | undefined): string {
  if (v == null) return "";
  const s = typeof v === "object" ? JSON.stringify(v) : String(v);
  return s.replace(/[\t\r\n]+/g, " ");
}

/** Comparable string form of a value (used for local filtering/search). */
export function valueString(v: Cell | undefined): string {
  if (v == null) return "";
  return typeof v === "object" ? JSON.stringify(v) : String(v);
}

const DATE_LIKE = /^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?)?([+-]\d{2}(:?\d{2})?|Z)?$/;

/** Query results arrive without types: infer a kind per column from the values. */
export function inferKinds(columns: ColumnInfo[], rows: Cell[][]): ColumnInfo[] {
  return columns.map((col, j) => {
    if (col.kind !== "other" || col.type) return col;
    let num = 0;
    let bool = 0;
    let date = 0;
    let str = 0;
    let obj = 0;
    let seen = 0;
    for (const row of rows) {
      const v = row[j];
      if (v == null) continue;
      seen++;
      if (typeof v === "number") num++;
      else if (typeof v === "boolean") bool++;
      else if (typeof v === "string") {
        if (DATE_LIKE.test(v)) date++;
        else str++;
      } else obj++;
      if (seen >= 2000) break;
    }
    let kind: ColumnKind = "text";
    if (seen === 0) kind = "text";
    else if (num === seen) kind = "number";
    else if (bool === seen) kind = "boolean";
    else if (date === seen) kind = "datetime";
    else if (obj > 0) kind = "other";
    return { ...col, kind };
  });
}

export function kindLabel(kind: ColumnKind): string {
  switch (kind) {
    case "number":
      return "number";
    case "text":
      return "text";
    case "datetime":
      return "datetime";
    case "boolean":
      return "boolean";
    default:
      return "other";
  }
}

/** Zero-based column index → spreadsheet letters (0 → A, 26 → AA). */
export function colLetter(i: number): string {
  let s = "";
  let n = i + 1;
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Parse an ISO date/time from the service as UTC (no timezone shifting). */
export function parseIsoUTC(s: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?/.exec(s);
  if (!m) return Date.parse(s);
  const ms = m[7] ? Math.round(Number(`0.${m[7]}`) * 1000) : 0;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], m[4] ? +m[4] : 0, m[5] ? +m[5] : 0, m[6] ? +m[6] : 0, ms);
}

export type Period = "hour" | "day" | "week" | "month";

/** Human label for a timestamp at the given granularity. */
export function fmtTime(t: number, period: Period | "auto" = "auto", withYear = true): string {
  const d = new Date(t);
  const y = d.getUTCFullYear();
  const mon = MONTHS[d.getUTCMonth()];
  const day = d.getUTCDate();
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  if (period === "month") return `${mon} ${y}`;
  if (period === "hour") return `${mon} ${day}${withYear ? `, ${y}` : ""} ${hh}:${mm}`;
  if (period === "auto" && (d.getUTCHours() || d.getUTCMinutes() || d.getUTCSeconds())) {
    return `${mon} ${day}, ${y} ${hh}:${mm}`;
  }
  return withYear ? `${mon} ${day}, ${y}` : `${mon} ${day}`;
}

/** "2025-01-01T00:00:00" → "2025-01-01", keeping the time when it matters. */
export function fmtDateValue(v: number | string | null | undefined): string {
  if (v == null) return "—";
  if (typeof v === "number") return fmtNum(v);
  if (!ISO_DT.test(v)) return v;
  const s = v.replace("T", " ");
  return s.endsWith(" 00:00:00") ? s.slice(0, 10) : s;
}

export function fmtDuration(ms: number): string {
  const days = ms / 86400000;
  if (days >= 730) return `${trimZeros((days / 365.25).toFixed(1))} years`;
  if (days >= 60) return `${trimZeros((days / 30.44).toFixed(1))} months`;
  if (days >= 2) return `${Math.round(days)} days`;
  const hours = ms / 3600000;
  if (hours >= 1) return `${trimZeros(hours.toFixed(1))} hours`;
  return `${Math.round(ms / 60000)} minutes`;
}
