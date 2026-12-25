// Typed client for the data service (src-tauri/resources/data_service.py).
// All heavy lifting (paging, sorting, filtering, profiling) runs in DuckDB;
// the UI only receives pages of rows and summaries.
import { invoke } from "@tauri-apps/api/core";

export type ColumnKind = "number" | "text" | "datetime" | "boolean" | "other";

export interface ColumnInfo {
  name: string;
  /** DuckDB / database type name, e.g. DOUBLE, VARCHAR, TIMESTAMP. */
  type: string;
  kind: ColumnKind;
  pk?: boolean;
}

/** Where rows come from: a data file, a worksheet, or a database table. */
export interface DataSource {
  path: string;
  sheet?: string;
  table?: string;
}

export type FilterOp = "eq" | "neq" | "gt" | "gte" | "lt" | "lte" | "contains" | "is_null" | "not_null";

export interface Filter {
  column: string;
  op: FilterOp;
  value?: string | number;
}

export interface SortSpec {
  column: string;
  desc?: boolean;
}

export type Cell = string | number | boolean | null | unknown[] | Record<string, unknown>;

export interface RowsPage {
  columns: ColumnInfo[];
  rows: Cell[][];
  offset: number;
  /** Rows matching the current filters/search. */
  total: number;
}

export interface TableInfo {
  columns: ColumnInfo[];
  rowCount: number;
  size: number;
  format: string;
}

export interface HistogramBin {
  start: number;
  end: number;
  count: number;
}

export interface ColumnProfile {
  name: string;
  type: string;
  kind: ColumnKind;
  missing: number;
  missingPct: number;
  unique: number;
  flags: string[];
  min?: number | string | null;
  max?: number | string | null;
  mean?: number | null;
  std?: number | null;
  q1?: number | null;
  median?: number | null;
  q3?: number | null;
  outliers?: number;
  histogram?: HistogramBin[];
  top?: { value: string; count: number }[];
}

export interface DatasetProfile {
  rows: number;
  columns: number;
  missingCells: number;
  missingPct: number;
  duplicateRows: number | null;
  size: number;
  columnProfiles: ColumnProfile[];
}

export interface ColumnDetail {
  name: string;
  type: string;
  kind: ColumnKind;
  rows: number;
  missing: number;
  unique: number;
  quantiles?: { q: number; value: number | null }[];
  mean?: number | null;
  std?: number | null;
  histogram?: HistogramBin[];
  outliers?: number;
  outlierBounds?: [number, number];
  outlierSamples?: Cell[];
  min?: string | null;
  max?: string | null;
  period?: "hour" | "day" | "week" | "month";
  series?: { t: string; count: number }[];
  missingPeriods?: number | null;
  frequencies?: { value: string | null; count: number }[];
}

export interface SheetInfo {
  name: string;
  rows: number;
  columns: number;
}

export interface ExcelCell {
  /** Value (computed value for formulas when the workbook stores it). */
  v: Cell;
  /** Excel number format, when not General. */
  f?: string;
  /** Formula text, e.g. "=SUM(A1:A3)". */
  formula?: string;
  /** Basic style: bold, italic, underline, font color, fill, alignment. */
  s?: { b?: boolean; i?: boolean; u?: boolean | string; color?: string; bg?: string; align?: "left" | "center" | "right" };
}

export interface ExcelRange {
  sheet: string;
  rowOffset: number;
  rows: ExcelCell[][];
  maxRow: number;
  maxColumn: number;
  /** Zero-based inclusive merged ranges. */
  merged: { r1: number; c1: number; r2: number; c2: number }[];
  /** Zero-based column index → Excel width (characters). */
  columnWidths: Record<string, number>;
  /** Very large workbooks are read without styles/merges/formulas. */
  readOnlyMode: boolean;
}

export interface DbTable {
  name: string;
  type: "table" | "view";
  rows: number | null;
  columns: ColumnInfo[];
}

export interface QueryResult {
  columns: ColumnInfo[];
  rows: Cell[][];
  truncated: boolean;
}

export type Description =
  | ({ kind: "table"; format: string; size: number } & { columns: ColumnInfo[]; rowCount: number })
  | { kind: "excel"; format: string; size: number; sheets: SheetInfo[] }
  | { kind: "database"; format: string; size: number; tables: DbTable[] };

function call<T>(method: string, params: Record<string, unknown>): Promise<T> {
  return invoke<T>("data_request", { method, params });
}

export const dataApi = {
  describe: (path: string) => call<Description>("describe", { path }),
  info: (source: DataSource) => call<TableInfo>("info", { source }),
  rows: (source: DataSource, opts: { offset?: number; limit?: number; sort?: SortSpec[]; filters?: Filter[]; search?: string } = {}) =>
    call<RowsPage>("rows", { source, ...opts }),
  profile: (source: DataSource) => call<DatasetProfile>("profile", { source }),
  column: (source: DataSource, column: string) => call<ColumnDetail>("column", { source, column }),
  excelSheets: (path: string) => call<SheetInfo[]>("excel_sheets", { path }),
  excelRange: (path: string, sheet: string, rowOffset = 0, rowLimit = 200, colLimit = 100) =>
    call<ExcelRange>("excel_range", { path, sheet, row_offset: rowOffset, row_limit: rowLimit, col_limit: colLimit }),
  dbTables: (path: string) => call<DbTable[]>("db_tables", { path }),
  /** Read-only SQL against a sqlite/duckdb file. */
  dbQuery: (path: string, sql: string, limit = 500) => call<QueryResult>("db_query", { path, sql, limit }),
};
