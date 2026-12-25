// A pragmatic Excel number-format renderer covering the common cases:
// General, fixed decimals, thousands separators, percentages, currency
// (literal or [$€-409] locale symbols), accounting/negative sections,
// scientific notation, text "@", and date/time formats (yyyy-mm-dd, m/d/yy,
// d-mmm-yyyy, h:mm AM/PM, …). Dates arrive from the service as ISO strings
// (or as serial numbers when the cell isn't typed as a date).
import type { Cell } from "../../../lib/dataApi";

export type ExcelValueKind = "empty" | "number" | "date" | "text" | "bool" | "error";

export interface FormattedValue {
  text: string;
  kind: ExcelValueKind;
}

interface DateParts {
  y: number;
  mo: number; // 1-12
  d: number;
  h: number;
  mi: number;
  s: number;
  ms: number;
  dow: number; // 0 = Sunday
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?$/;
const TIME_RE = /^(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?$/;
const ERRORS = /^#(N\/A|VALUE!|REF!|DIV\/0!|NUM!|NAME\?|NULL!|SPILL!|CALC!)$/;

function partsFromUTC(t: number): DateParts {
  const d = new Date(t);
  return {
    y: d.getUTCFullYear(),
    mo: d.getUTCMonth() + 1,
    d: d.getUTCDate(),
    h: d.getUTCHours(),
    mi: d.getUTCMinutes(),
    s: d.getUTCSeconds(),
    ms: d.getUTCMilliseconds(),
    dow: d.getUTCDay(),
  };
}

function partsFromIso(s: string): DateParts | null {
  const m = ISO_RE.exec(s);
  if (m) {
    const ms = m[7] ? Math.round(Number(`0.${m[7]}`) * 1000) : 0;
    return partsFromUTC(Date.UTC(+m[1], +m[2] - 1, +m[3], m[4] ? +m[4] : 0, m[5] ? +m[5] : 0, m[6] ? +m[6] : 0, ms));
  }
  const t = TIME_RE.exec(s);
  if (t) return partsFromUTC(Date.UTC(1899, 11, 31, +t[1], +t[2], t[3] ? +t[3] : 0));
  return null;
}

/** Excel serial date (1900 system) → parts. */
function partsFromSerial(n: number): DateParts {
  return partsFromUTC(Math.round(Date.UTC(1899, 11, 30) + n * 86400000));
}

/** Split a format into its ;-separated sections, honoring quotes and brackets. */
function sections(fmt: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote = false;
  let bracket = false;
  for (let i = 0; i < fmt.length; i++) {
    const ch = fmt[i];
    if (ch === "\\" && !quote) {
      cur += ch + (fmt[i + 1] ?? "");
      i++;
      continue;
    }
    if (ch === '"') quote = !quote;
    else if (ch === "[" && !quote) bracket = true;
    else if (ch === "]" && !quote) bracket = false;
    if (ch === ";" && !quote && !bracket) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

function stripForDetection(section: string): string {
  return section
    .replace(/"[^"]*"/g, "")
    .replace(/\\./g, "")
    .replace(/\[(h+|m+|s+)\]/gi, "$1")
    .replace(/\[[^\]]*\]/g, "")
    .replace(/[_*]./g, "");
}

export function isDateFormat(section: string): boolean {
  const s = stripForDetection(section).replace(/\.0+/g, "");
  return /[ymdhs]/i.test(s) && !/[0#?]/.test(s) && !/^general$/i.test(s.trim());
}

function pad(n: number, w = 2): string {
  return String(n).padStart(w, "0");
}

const DATE_TOKEN = /"[^"]*"|\\.|\[[^\]]*\]|_.|\*.|yyyy|yy|y+|mmmmm|mmmm|mmm|mm|m|dddd|ddd|dd|d|hh|h|ss|s|AM\/PM|A\/P|\.0+|e|./gi;

function formatDate(p: DateParts, section: string): string {
  const tokens = section.match(DATE_TOKEN) ?? [];
  const ampm = /AM\/PM|A\/P/i.test(section);
  const kinds = tokens.map((t) => {
    const l = t.toLowerCase();
    if (/^(h+|\[h+\])$/.test(l)) return "h";
    if (/^(s+|\[s+\])$/.test(l)) return "s";
    if (/^m+$/.test(l)) return "m";
    if (/^(y+|d+|e)$/.test(l)) return "date";
    return "lit";
  });
  let out = "";
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const l = t.toLowerCase();
    if (t.startsWith('"')) {
      out += t.slice(1, -1);
      continue;
    }
    if (t.startsWith("\\")) {
      out += t.slice(1);
      continue;
    }
    if (t.startsWith("_")) {
      out += " ";
      continue;
    }
    if (t.startsWith("*")) continue;
    if (t.startsWith("[")) {
      const inner = l.slice(1, -1);
      if (/^h+$/.test(inner)) out += String(p.h);
      else if (/^m+$/.test(inner)) out += pad(p.mi);
      else if (/^s+$/.test(inner)) out += pad(p.s);
      continue;
    }
    if (kinds[i] === "m") {
      // Minutes when right after hours or right before seconds; otherwise month.
      let prev = "";
      for (let j = i - 1; j >= 0; j--) if (kinds[j] !== "lit") {
        prev = kinds[j];
        break;
      }
      let next = "";
      for (let j = i + 1; j < tokens.length; j++) if (kinds[j] !== "lit") {
        next = kinds[j];
        break;
      }
      const minutes = (prev === "h" || next === "s") && l.length <= 2;
      if (minutes) out += l.length === 2 ? pad(p.mi) : String(p.mi);
      else if (l.length === 1) out += String(p.mo);
      else if (l.length === 2) out += pad(p.mo);
      else if (l.length === 3) out += MONTHS[p.mo - 1].slice(0, 3);
      else if (l.length === 5) out += MONTHS[p.mo - 1][0];
      else out += MONTHS[p.mo - 1];
      continue;
    }
    if (/^y+$/.test(l)) {
      out += l.length <= 2 ? pad(p.y % 100) : String(p.y);
      continue;
    }
    if (l === "e") {
      out += String(p.y);
      continue;
    }
    if (/^d+$/.test(l)) {
      if (l.length === 1) out += String(p.d);
      else if (l.length === 2) out += pad(p.d);
      else if (l.length === 3) out += DAYS[p.dow].slice(0, 3);
      else out += DAYS[p.dow];
      continue;
    }
    if (/^h+$/.test(l)) {
      const h = ampm ? p.h % 12 || 12 : p.h;
      out += l.length >= 2 ? pad(h) : String(h);
      continue;
    }
    if (/^s+$/.test(l)) {
      out += l.length >= 2 ? pad(p.s) : String(p.s);
      continue;
    }
    if (l === "am/pm") {
      out += p.h < 12 ? "AM" : "PM";
      continue;
    }
    if (l === "a/p") {
      out += p.h < 12 ? "A" : "P";
      continue;
    }
    if (/^\.0+$/.test(l)) {
      out += "." + pad(p.ms, 3).slice(0, l.length - 1).padEnd(l.length - 1, "0");
      continue;
    }
    out += t;
  }
  return out;
}

function defaultDate(p: DateParts, hasDate: boolean): string {
  const date = `${p.y}-${pad(p.mo)}-${pad(p.d)}`;
  const time = `${pad(p.h)}:${pad(p.mi)}${p.s ? `:${pad(p.s)}` : ""}`;
  if (!hasDate) return time;
  return p.h || p.mi || p.s ? `${date} ${time}` : date;
}

/** Excel's "General": up to ~11 significant digits, scientific for extremes. */
export function generalNumber(v: number): string {
  if (!Number.isFinite(v)) return String(v);
  const abs = Math.abs(v);
  if (Number.isInteger(v) && abs < 1e11) return String(v);
  if (abs !== 0 && (abs >= 1e11 || abs < 1e-9)) {
    const [m, e] = v.toExponential(5).split("e");
    const mant = m.includes(".") ? m.replace(/\.?0+$/, "") : m;
    const exp = Number(e);
    return `${mant}E${exp < 0 ? "-" : "+"}${pad(Math.abs(exp))}`;
  }
  return String(parseFloat(v.toPrecision(10)));
}

function group(intStr: string): string {
  return intStr.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function formatNumber(v: number, section: string, signed: boolean): string {
  // Locale currency [$€-407] → literal symbol; drop colors/conditions.
  let s = section.replace(/\[\$([^\]-]*)(?:-[^\]]*)?\]/g, (_m, sym: string) => (sym ? `"${sym}"` : ""));
  s = s.replace(/\[[^\]]*\]/g, "");
  if (s.trim() === "@") return generalNumber(v);
  if (/^general$/i.test(s.trim())) return generalNumber(v);

  let prefix = "";
  let suffix = "";
  let pattern = "";
  let percent = 0;
  let state = "pre" as "pre" | "pat" | "post";
  const lit = (text: string) => {
    if (state === "pre") prefix += text;
    else {
      state = "post";
      suffix += text;
    }
  };
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '"') {
      const end = s.indexOf('"', i + 1);
      lit(s.slice(i + 1, end < 0 ? undefined : end));
      i = end < 0 ? s.length : end;
    } else if (ch === "\\") {
      lit(s[i + 1] ?? "");
      i++;
    } else if (ch === "_") {
      lit(" ");
      i++;
    } else if (ch === "*") {
      i++;
    } else if (ch === "%") {
      percent++;
      lit("%");
    } else if ("0#?".includes(ch) || ((ch === "." || ch === ",") && state !== "post" && /[0#?]/.test(s.slice(i + 1, i + 2) + pattern))) {
      if (state === "post") {
        // A second numeric run (e.g. fractions): keep it simple.
        continue;
      }
      state = "pat";
      pattern += ch;
    } else if ((ch === "E" || ch === "e") && state === "pat" && /[+-]/.test(s[i + 1] ?? "")) {
      pattern += s.slice(i, i + 2);
      i++;
      while (i + 1 < s.length && "0#?".includes(s[i + 1])) pattern += s[++i];
    } else if (ch === "," && state === "pat") {
      pattern += ch;
    } else {
      lit(ch);
    }
  }
  if (!pattern) return prefix + suffix || generalNumber(v);

  let value = v * 100 ** percent;
  // Trailing commas scale by thousands (#,##0,  → thousands).
  const scaleMatch = /(,+)(?=$|E)/.exec(pattern.replace(/[^0#?.,E+-]/g, ""));
  if (scaleMatch && /[0#?]/.test(pattern.slice(0, scaleMatch.index))) {
    value /= 1000 ** scaleMatch[1].length;
    pattern = pattern.slice(0, scaleMatch.index) + pattern.slice(scaleMatch.index + scaleMatch[1].length);
  }
  const negative = value < 0;
  const abs = Math.abs(value);

  const expMatch = /E[+-]/i.exec(pattern);
  let body: string;
  if (expMatch) {
    const mantPat = pattern.slice(0, expMatch.index);
    const decimals = (mantPat.split(".")[1] ?? "").replace(/[^0#?]/g, "").length;
    const [m, e] = abs.toExponential(decimals).split("e");
    const exp = Number(e);
    const expDigits = Math.max(1, pattern.slice(expMatch.index + 2).length);
    body = `${m}E${exp < 0 ? "-" : "+"}${String(Math.abs(exp)).padStart(expDigits, "0")}`;
  } else {
    const [intPat, decPat = ""] = pattern.split(".");
    const decPlaces = decPat.replace(/[^0#?]/g, "");
    const decimals = decPlaces.length;
    const minDecimals = decPlaces.replace(/[#?]+$/, "").length;
    let str = abs.toFixed(decimals);
    let [ip, dp = ""] = str.split(".");
    while (dp.length > minDecimals && dp.endsWith("0")) dp = dp.slice(0, -1);
    const minInt = (intPat.match(/0/g) ?? []).length;
    if (ip === "0" && minInt === 0) ip = "";
    ip = ip.padStart(minInt, "0");
    if (intPat.includes(",")) ip = group(ip);
    str = dp ? `${ip}.${dp}` : decimals && decPat.includes("0") ? `${ip}.` : ip;
    body = str === "" ? (pattern.includes("0") ? "0" : "") : str;
    if (body.endsWith(".")) body = body.slice(0, -1);
  }
  const isZero = Number(body.replace(/[^0-9.]/g, "")) === 0;
  const sign = signed && negative && !isZero ? "-" : "";
  return (sign + prefix + body + suffix).replace(/\s+$/, "").replace(/^\s+/, "");
}

/** Render a cell value with its Excel number format. */
export function formatExcelValue(v: Cell, fmt?: string): FormattedValue {
  if (v == null || v === "") return { text: "", kind: "empty" };
  if (typeof v === "boolean") return { text: v ? "TRUE" : "FALSE", kind: "bool" };
  const secs = fmt ? sections(fmt) : [];
  if (typeof v === "number") {
    if (!fmt || /^general$/i.test(fmt.trim())) return { text: generalNumber(v), kind: "number" };
    let section = secs[0];
    let signed = true;
    if (v < 0 && secs.length > 1 && secs[1] !== "") {
      section = secs[1];
      signed = false;
    } else if (v === 0 && secs.length > 2 && secs[2] !== "") {
      section = secs[2];
    }
    if (isDateFormat(section)) {
      try {
        return { text: formatDate(partsFromSerial(v), section), kind: "date" };
      } catch {
        return { text: generalNumber(v), kind: "number" };
      }
    }
    try {
      return { text: formatNumber(v, section, signed), kind: "number" };
    } catch {
      return { text: generalNumber(v), kind: "number" };
    }
  }
  if (typeof v === "string") {
    if (ERRORS.test(v)) return { text: v, kind: "error" };
    const parts = partsFromIso(v);
    if (parts) {
      const section = secs[0];
      if (section && isDateFormat(section)) return { text: formatDate(parts, section), kind: "date" };
      return { text: defaultDate(parts, !TIME_RE.test(v)), kind: "date" };
    }
    // Text sections ("@" or a 4th section) can wrap text with literals.
    const textSection = secs.length >= 4 ? secs[3] : secs.find((x) => x.includes("@"));
    if (textSection && textSection.includes("@") && textSection.trim() !== "@") {
      const wrapped = textSection.replace(/"([^"]*)"/g, "$1").replace(/_./g, " ").replace(/\\(.)/g, "$1").replace("@", v);
      return { text: wrapped.trim(), kind: "text" };
    }
    return { text: v, kind: "text" };
  }
  return { text: JSON.stringify(v), kind: "text" };
}
