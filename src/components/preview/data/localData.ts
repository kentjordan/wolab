// In-memory paging for results that already live in the UI (SQL query
// results, capped by the service). Mirrors the service's sort/filter/search
// semantics so the same DataGrid works for both.
import type { Cell, ColumnInfo, Filter, SortSpec } from "../../../lib/dataApi";
import type { FetchPage, PageQuery } from "./DataGrid";
import { valueString } from "./format";

function compare(a: Cell | undefined, b: Cell | undefined): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "boolean" && typeof b === "boolean") return a === b ? 0 : a ? 1 : -1;
  const sa = valueString(a);
  const sb = valueString(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function matches(v: Cell | undefined, f: Filter, numeric: boolean): boolean {
  switch (f.op) {
    case "is_null":
      return v == null;
    case "not_null":
      return v != null;
    case "contains":
      return v != null && valueString(v).toLowerCase().includes(String(f.value ?? "").toLowerCase());
    default: {
      if (v == null) return false;
      let cmp: number;
      if (numeric) {
        const a = Number(v);
        const b = Number(f.value);
        if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
        cmp = a - b;
      } else {
        const a = valueString(v);
        const b = String(f.value ?? "");
        cmp = a < b ? -1 : a > b ? 1 : 0;
      }
      switch (f.op) {
        case "eq":
          return cmp === 0;
        case "neq":
          return cmp !== 0;
        case "gt":
          return cmp > 0;
        case "gte":
          return cmp >= 0;
        case "lt":
          return cmp < 0;
        case "lte":
          return cmp <= 0;
      }
      return true;
    }
  }
}

function buildIndex(columns: ColumnInfo[], rows: Cell[][], sort: SortSpec[], filters: Filter[], search: string): number[] {
  const pos = new Map(columns.map((c, i) => [c.name, i]));
  const active = filters
    .map((f) => ({ f, i: pos.get(f.column), numeric: columns[pos.get(f.column) ?? -1]?.kind === "number" }))
    .filter((x): x is { f: Filter; i: number; numeric: boolean } => x.i !== undefined);
  const needle = search.toLowerCase();
  const idx: number[] = [];
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    if (!active.every(({ f, i, numeric }) => matches(row[i], f, numeric))) continue;
    if (needle && !row.some((v) => v != null && valueString(v).toLowerCase().includes(needle))) continue;
    idx.push(r);
  }
  const keys = sort.map((s) => ({ i: pos.get(s.column), desc: !!s.desc })).filter((k): k is { i: number; desc: boolean } => k.i !== undefined);
  if (keys.length) {
    idx.sort((ra, rb) => {
      for (const k of keys) {
        const a = rows[ra][k.i];
        const b = rows[rb][k.i];
        // NULLS LAST in both directions, like the service.
        if (a == null || b == null) {
          if (a == null && b == null) continue;
          return a == null ? 1 : -1;
        }
        const c = compare(a, b);
        if (c !== 0) return k.desc ? -c : c;
      }
      return ra - rb;
    });
  }
  return idx;
}

export function localFetcher(columns: ColumnInfo[], rows: Cell[][]): FetchPage {
  let lastKey = "";
  let index: number[] = [];
  return async (q: PageQuery) => {
    const key = JSON.stringify([q.sort, q.filters, q.search]);
    if (key !== lastKey) {
      index = buildIndex(columns, rows, q.sort, q.filters, q.search);
      lastKey = key;
    }
    return {
      columns,
      rows: index.slice(q.offset, q.offset + q.limit).map((i) => rows[i]),
      offset: q.offset,
      total: index.length,
    };
  };
}
