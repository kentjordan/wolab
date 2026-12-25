#!/usr/bin/env python3
# /// script
# requires-python = ">=3.10,<3.15"
# dependencies = ["duckdb>=1.1", "pyarrow>=15", "openpyxl>=3.1", "xlrd>=2.0"]
# ///
"""wolab data service.

A long-lived JSON-RPC process (one request per stdin line, one response per
stdout line) that previews and profiles datasets without loading them into the
UI: the IDE asks for one page of rows, a profile, or a column summary at a time.

Sources:
    {"path": ".../file.csv"}                      csv/tsv/parquet/feather/arrow/jsonl
    {"path": ".../book.xlsx", "sheet": "Sheet1"}  a worksheet as a table
    {"path": ".../app.db", "table": "users"}       a table in sqlite/duckdb

Everything is read-only: database files are opened read-only and nothing is
ever written back to the source files.
"""

from __future__ import annotations

import datetime as _dt
import decimal
import json
import math
import os
import sqlite3
import sys
import threading
import traceback
from typing import Any

import duckdb

TABLE_FORMATS = {"csv", "tsv", "parquet", "feather", "arrow", "jsonl", "ndjson"}
SQLITE_EXT = {"sqlite", "sqlite3", "db"}
MAX_PAGE = 2000
NUMERIC = ("TINYINT", "SMALLINT", "INTEGER", "BIGINT", "HUGEINT", "UTINYINT", "USMALLINT", "UINTEGER",
           "UBIGINT", "UHUGEINT", "FLOAT", "DOUBLE", "REAL", "DECIMAL")
TEMPORAL = ("DATE", "TIMESTAMP", "TIME")

_con = duckdb.connect(":memory:")
_lock = threading.Lock()
_views: dict[str, tuple[str, float]] = {}  # source key -> (view name, mtime)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def run(sql: str, params: list | None = None) -> list:
    """Execute on the shared connection and consume the whole result
    (DuckDB refuses further work while a result is partially fetched)."""
    return _con.execute(sql, params or []).fetchall()


def one(sql: str, params: list | None = None):
    rows = run(sql, params)
    return rows[0] if rows else None


def q(name: str) -> str:
    """Quote an SQL identifier."""
    return '"' + str(name).replace('"', '""') + '"'


def ext_of(path: str) -> str:
    return os.path.splitext(path)[1].lower().lstrip(".")


def jsonable(v: Any) -> Any:
    if v is None or isinstance(v, (bool, int, str)):
        return v
    if isinstance(v, float):
        return None if math.isnan(v) or math.isinf(v) else v
    if isinstance(v, decimal.Decimal):
        return float(v)
    if isinstance(v, (_dt.datetime, _dt.date, _dt.time)):
        return v.isoformat()
    if isinstance(v, _dt.timedelta):
        return str(v)
    if isinstance(v, (bytes, bytearray, memoryview)):
        return f"<{len(bytes(v))} bytes>"
    if isinstance(v, (list, tuple)):
        return [jsonable(x) for x in v]
    if isinstance(v, dict):
        return {str(k): jsonable(x) for k, x in v.items()}
    return str(v)


def kind_of(dtype: str) -> str:
    t = dtype.upper()
    if t.startswith("BOOL"):
        return "boolean"
    if t.startswith(NUMERIC) or t.startswith("DECIMAL"):
        return "number"
    if t.startswith(TEMPORAL):
        return "datetime"
    if t.startswith("VARCHAR") or t.startswith("TEXT") or t.startswith("ENUM") or t == "UUID":
        return "text"
    return "other"


def source_key(src: dict) -> str:
    return json.dumps([src.get("path"), src.get("sheet"), src.get("table")])


def view_for(src: dict) -> str:
    """A DuckDB view (or table) exposing the source, refreshed when the file changes."""
    path = src["path"]
    mtime = os.path.getmtime(path)
    key = source_key(src)
    cached = _views.get(key)
    if cached and cached[1] == mtime:
        return cached[0]
    name = f"src_{len(_views) + 1}_{abs(hash(key)) % 10**8}"
    ext = ext_of(path)
    lit = "'" + path.replace("'", "''") + "'"
    if src.get("table"):
        _load_db_table(name, path, src["table"])
    elif src.get("sheet") is not None:
        _load_sheet(name, path, src["sheet"])
    elif ext == "csv":
        run(f"CREATE OR REPLACE VIEW {name} AS SELECT * FROM read_csv({lit}, sample_size=20480)")
    elif ext == "tsv":
        run(f"CREATE OR REPLACE VIEW {name} AS SELECT * FROM read_csv({lit}, delim='\\t', sample_size=20480)")
    elif ext == "parquet":
        run(f"CREATE OR REPLACE VIEW {name} AS SELECT * FROM read_parquet({lit})")
    elif ext in ("jsonl", "ndjson"):
        run(f"CREATE OR REPLACE VIEW {name} AS SELECT * FROM read_json({lit}, format='newline_delimited')")
    elif ext in ("feather", "arrow"):
        import pyarrow as pa
        import pyarrow.feather as feather
        try:
            table = feather.read_table(path, memory_map=True)
        except Exception:
            with pa.memory_map(path) as source:
                table = pa.ipc.open_file(source).read_all()
        _con.register(name, table)
    else:
        raise ValueError(f"Unsupported data format: .{ext}")
    _views[key] = (name, mtime)
    return name


def _load_db_table(name: str, path: str, table: str) -> None:
    ext = ext_of(path)
    if ext == "duckdb":
        run(f"ATTACH IF NOT EXISTS '{path.replace(chr(39), chr(39) * 2)}' AS {q('db_' + name)} (READ_ONLY)")
        run(f"CREATE OR REPLACE VIEW {name} AS SELECT * FROM {q('db_' + name)}.{q(table)}")
        return
    import pyarrow as pa
    con = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        con.execute("PRAGMA query_only = ON")
        cur = con.execute(f"SELECT * FROM {q(table)} LIMIT 500000")
        cols = [d[0] for d in cur.description]
        rows = cur.fetchall()
    finally:
        con.close()
    data = {c: [jsonable(r[i]) if isinstance(r[i], (bytes, bytearray)) else r[i] for r in rows] for i, c in enumerate(cols)}
    try:
        tbl = pa.table(data)
    except Exception:
        tbl = pa.table({c: [None if v is None else str(v) for v in vals] for c, vals in data.items()})
    _con.register(name, tbl)


def _load_sheet(name: str, path: str, sheet: str) -> None:
    import pyarrow as pa
    rows = _sheet_values(path, sheet, limit=500000)
    if not rows:
        _con.register(name, pa.table({"column_1": []}))
        return
    header = rows[0]
    if all(isinstance(h, str) and h for h in header) and len(set(header)) == len(header):
        cols, body = [str(h) for h in header], rows[1:]
    else:
        cols, body = [f"column_{i + 1}" for i in range(len(header))], rows
    width = len(cols)
    columns: dict[str, list] = {c: [] for c in cols}
    for r in body:
        for i, c in enumerate(cols):
            columns[c].append(r[i] if i < len(r) else None)
    try:
        tbl = pa.table(columns)
    except Exception:
        tbl = pa.table({c: [None if v is None else str(v) for v in vals] for c, vals in columns.items()})
    _con.register(name, tbl)
    del width


def _sheet_values(path: str, sheet: str, limit: int) -> list[list]:
    if ext_of(path) == "xls":
        import xlrd
        book = xlrd.open_workbook(path, on_demand=True)
        sh = book.sheet_by_name(sheet)
        out = []
        for r in range(min(sh.nrows, limit)):
            out.append([_xls_value(book, sh.cell(r, c)) for c in range(sh.ncols)])
        return out
    import openpyxl
    wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
    try:
        ws = wb[sheet]
        out = []
        for i, row in enumerate(ws.iter_rows(values_only=True)):
            if i >= limit:
                break
            out.append(list(row))
        return out
    finally:
        wb.close()


def _xls_value(book, cell):
    import xlrd
    if cell.ctype == xlrd.XL_CELL_DATE:
        try:
            return xlrd.xldate.xldate_as_datetime(cell.value, book.datemode)
        except Exception:
            return cell.value
    if cell.ctype in (xlrd.XL_CELL_EMPTY, xlrd.XL_CELL_BLANK):
        return None
    if cell.ctype == xlrd.XL_CELL_BOOLEAN:
        return bool(cell.value)
    return cell.value


def columns_of(view: str) -> list[dict]:
    rows = run(f"DESCRIBE SELECT * FROM {view}")
    return [{"name": r[0], "type": r[1], "kind": kind_of(r[1])} for r in rows]


def where_clause(cols: list[dict], filters: list[dict] | None, search: str | None) -> tuple[str, list]:
    parts: list[str] = []
    params: list[Any] = []
    names = {c["name"] for c in cols}
    for f in filters or []:
        col = f.get("column")
        if col not in names:
            continue
        op = f.get("op", "eq")
        ident = q(col)
        value = f.get("value")
        if op == "is_null":
            parts.append(f"{ident} IS NULL")
        elif op == "not_null":
            parts.append(f"{ident} IS NOT NULL")
        elif op == "contains":
            parts.append(f"CAST({ident} AS VARCHAR) ILIKE ?")
            params.append(f"%{value}%")
        elif op in ("eq", "neq", "gt", "gte", "lt", "lte"):
            sym = {"eq": "=", "neq": "<>", "gt": ">", "gte": ">=", "lt": "<", "lte": "<="}[op]
            kind = next(c["kind"] for c in cols if c["name"] == col)
            if kind == "number":
                parts.append(f"{ident} {sym} ?")
                params.append(float(value))
            else:
                parts.append(f"CAST({ident} AS VARCHAR) {sym} ?")
                params.append(str(value))
    if search:
        ors = [f"CAST({q(c['name'])} AS VARCHAR) ILIKE ?" for c in cols]
        if ors:
            parts.append("(" + " OR ".join(ors) + ")")
            params.extend([f"%{search}%"] * len(ors))
    return (" WHERE " + " AND ".join(parts)) if parts else "", params


# ---------------------------------------------------------------------------
# Methods
# ---------------------------------------------------------------------------

def m_describe(path: str) -> dict:
    """What kind of file this is and what it contains."""
    ext = ext_of(path)
    size = os.path.getsize(path)
    if ext in TABLE_FORMATS:
        view = view_for({"path": path})
        cols = columns_of(view)
        count = one(f"SELECT count(*) FROM {view}")[0]
        return {"kind": "table", "format": ext, "size": size, "columns": cols, "rowCount": count}
    if ext in ("xlsx", "xlsm", "xls"):
        return {"kind": "excel", "format": ext, "size": size, "sheets": m_excel_sheets(path)}
    if ext in SQLITE_EXT or ext == "duckdb":
        return {"kind": "database", "format": ext, "size": size, "tables": m_db_tables(path)}
    raise ValueError(f"Unsupported data format: .{ext}")


def m_info(source: dict) -> dict:
    view = view_for(source)
    cols = columns_of(view)
    count = one(f"SELECT count(*) FROM {view}")[0]
    return {"columns": cols, "rowCount": count, "size": os.path.getsize(source["path"]), "format": ext_of(source["path"])}


def m_rows(source: dict, offset: int = 0, limit: int = 200, sort: list | None = None,
           filters: list | None = None, search: str | None = None) -> dict:
    view = view_for(source)
    cols = columns_of(view)
    names = {c["name"] for c in cols}
    where, params = where_clause(cols, filters, search)
    order = ", ".join(
        f"{q(s['column'])} {'DESC' if s.get('desc') else 'ASC'} NULLS LAST" for s in (sort or []) if s.get("column") in names
    )
    limit = max(1, min(int(limit), MAX_PAGE))
    offset = max(0, int(offset))
    sql = f"SELECT * FROM {view}{where}{' ORDER BY ' + order if order else ''} LIMIT {limit} OFFSET {offset}"
    rows = run(sql, params)
    total = one(f"SELECT count(*) FROM {view}{where}", params)[0]
    return {"columns": cols, "rows": [[jsonable(v) for v in r] for r in rows], "offset": offset, "total": total}


def m_profile(source: dict) -> dict:
    view = view_for(source)
    cols = columns_of(view)
    total = one(f"SELECT count(*) FROM {view}")[0]
    try:
        distinct_rows = one(f"SELECT count(*) FROM (SELECT DISTINCT * FROM {view})")[0]
        duplicates = total - distinct_rows
    except Exception:
        duplicates = None
    out_cols = []
    missing_cells = 0
    for c in cols:
        ident = q(c["name"])
        nonnull, distinct = one(f"SELECT count({ident}), approx_count_distinct({ident}) FROM {view}")
        missing = total - nonnull
        missing_cells += missing
        info: dict[str, Any] = {
            "name": c["name"], "type": c["type"], "kind": c["kind"], "missing": missing,
            "missingPct": (missing / total * 100) if total else 0.0, "unique": distinct, "flags": [],
        }
        if c["kind"] == "number" and nonnull:
            r = one(
                f"SELECT min({ident}), max({ident}), avg({ident}), stddev_samp({ident}), "
                f"quantile_cont({ident}, 0.25), median({ident}), quantile_cont({ident}, 0.75) FROM {view}"
            )
            mn, mx, mean, std, q1, med, q3 = [jsonable(float(x)) if x is not None else None for x in r]
            info.update({"min": mn, "max": mx, "mean": mean, "std": std, "q1": q1, "median": med, "q3": q3})
            if q1 is not None and q3 is not None:
                iqr = q3 - q1
                lo, hi = q1 - 1.5 * iqr, q3 + 1.5 * iqr
                info["outliers"] = one(
                    f"SELECT count(*) FROM {view} WHERE {ident} < ? OR {ident} > ?", [lo, hi]
                )[0]
                if info["outliers"]:
                    info["flags"].append(f"{info['outliers']} outliers (IQR rule)")
            info["histogram"] = _histogram(view, ident, mn, mx, 24)
        elif c["kind"] == "datetime" and nonnull:
            mn, mx = one(f"SELECT min({ident}), max({ident}) FROM {view}")
            info.update({"min": jsonable(mn), "max": jsonable(mx)})
        if c["kind"] in ("text", "boolean", "other") and nonnull:
            top = run(
                f"SELECT CAST({ident} AS VARCHAR) v, count(*) n FROM {view} WHERE {ident} IS NOT NULL "
                f"GROUP BY 1 ORDER BY n DESC LIMIT 5"
            )
            info["top"] = [{"value": v, "count": n} for v, n in top]
        if total and missing / total > 0.5:
            info["flags"].append("mostly missing")
        if nonnull and distinct <= 1:
            info["flags"].append("constant")
        if c["kind"] == "text" and total and distinct >= 0.95 * nonnull and nonnull > 50:
            info["flags"].append("high cardinality / likely identifier")
        out_cols.append(info)
    return {
        "rows": total, "columns": len(cols), "missingCells": missing_cells,
        "missingPct": (missing_cells / (total * len(cols)) * 100) if total and cols else 0.0,
        "duplicateRows": duplicates, "size": os.path.getsize(source["path"]), "columnProfiles": out_cols,
    }


def _histogram(view: str, ident: str, mn: Any, mx: Any, bins: int) -> list[dict]:
    if mn is None or mx is None:
        return []
    if mn == mx:
        n = one(f"SELECT count({ident}) FROM {view}")[0]
        return [{"start": mn, "end": mx, "count": n}]
    width = (mx - mn) / bins
    rows = _con.execute(
        f"SELECT least(floor(({ident} - ?) / ?), ?)::INTEGER b, count(*) FROM {view} "
        f"WHERE {ident} IS NOT NULL GROUP BY b ORDER BY b",
        [mn, width, bins - 1],
    ).fetchall()
    counts = {int(b): n for b, n in rows}
    return [{"start": mn + i * width, "end": mn + (i + 1) * width, "count": counts.get(i, 0)} for i in range(bins)]


def m_column(source: dict, column: str) -> dict:
    """Detailed view of one column: distribution, quantiles, frequencies, time series."""
    view = view_for(source)
    cols = {c["name"]: c for c in columns_of(view)}
    if column not in cols:
        raise ValueError(f"Unknown column: {column}")
    c = cols[column]
    ident = q(column)
    total, nonnull, distinct = one(
        f"SELECT count(*), count({ident}), approx_count_distinct({ident}) FROM {view}"
    )
    out: dict[str, Any] = {"name": column, "type": c["type"], "kind": c["kind"], "rows": total,
                           "missing": total - nonnull, "unique": distinct}
    if c["kind"] == "number" and nonnull:
        qs = [0.0, 0.01, 0.05, 0.25, 0.5, 0.75, 0.95, 0.99, 1.0]
        vals = one(f"SELECT {', '.join(f'quantile_cont({ident}, {p})' for p in qs)} FROM {view}")
        out["quantiles"] = [{"q": p, "value": jsonable(float(v)) if v is not None else None} for p, v in zip(qs, vals)]
        mean, std = one(f"SELECT avg({ident}), stddev_samp({ident}) FROM {view}")
        out.update({"mean": jsonable(mean), "std": jsonable(std)})
        mn, mx = vals[0], vals[-1]
        out["histogram"] = _histogram(view, ident, float(mn), float(mx), 40)
        q1, q3 = vals[3], vals[5]
        if q1 is not None and q3 is not None:
            iqr = q3 - q1
            lo, hi = q1 - 1.5 * iqr, q3 + 1.5 * iqr
            out["outlierBounds"] = [jsonable(lo), jsonable(hi)]
            out["outliers"] = one(f"SELECT count(*) FROM {view} WHERE {ident} < ? OR {ident} > ?", [lo, hi])[0]
            out["outlierSamples"] = [jsonable(r[0]) for r in run(
                f"SELECT {ident} FROM {view} WHERE {ident} < ? OR {ident} > ? LIMIT 20", [lo, hi])]
    elif c["kind"] == "datetime" and nonnull:
        mn, mx = one(f"SELECT min({ident}), max({ident}) FROM {view}")
        out.update({"min": jsonable(mn), "max": jsonable(mx)})
        span_days = 0.0
        try:
            span_days = (mx - mn).total_seconds() / 86400 if hasattr(mx - mn, "total_seconds") else 0.0
        except Exception:
            pass
        period = "hour" if span_days <= 3 else "day" if span_days <= 400 else "week" if span_days <= 2000 else "month"
        rows = run(
            f"SELECT date_trunc('{period}', {ident}) t, count(*) FROM {view} WHERE {ident} IS NOT NULL GROUP BY t ORDER BY t"
        )
        out["period"] = period
        out["series"] = [{"t": jsonable(t), "count": n} for t, n in rows]
        try:
            missing_periods = one(
                f"SELECT count(*) FROM generate_series(date_trunc('{period}', ?::TIMESTAMP), ?::TIMESTAMP, INTERVAL 1 {period}) g(t) "
                f"WHERE t NOT IN (SELECT date_trunc('{period}', {ident})::TIMESTAMP FROM {view} WHERE {ident} IS NOT NULL)",
                [mn, mx],
            )[0]
            out["missingPeriods"] = missing_periods
        except Exception:
            out["missingPeriods"] = None
    if c["kind"] != "number" or distinct <= 30:
        freq = run(
            f"SELECT CAST({ident} AS VARCHAR) v, count(*) n FROM {view} GROUP BY 1 ORDER BY n DESC LIMIT 50"
        )
        out["frequencies"] = [{"value": v, "count": n} for v, n in freq]
    return out


def m_excel_sheets(path: str) -> list[dict]:
    if ext_of(path) == "xls":
        import xlrd
        book = xlrd.open_workbook(path, on_demand=True)
        return [{"name": s.name, "rows": s.nrows, "columns": s.ncols} for s in (book.sheet_by_index(i) for i in range(book.nsheets))]
    import openpyxl
    wb = openpyxl.load_workbook(path, read_only=True)
    try:
        return [{"name": ws.title, "rows": ws.max_row or 0, "columns": ws.max_column or 0} for ws in wb.worksheets]
    finally:
        wb.close()


def m_excel_range(path: str, sheet: str, row_offset: int = 0, row_limit: int = 200, col_limit: int = 100) -> dict:
    """A window of a worksheet with values, display formats, formulas, basic styles and merged ranges."""
    row_limit = max(1, min(int(row_limit), 1000))
    col_limit = max(1, min(int(col_limit), 300))
    if ext_of(path) == "xls":
        return _xls_range(path, sheet, row_offset, row_limit, col_limit)
    import openpyxl
    from openpyxl.utils import get_column_letter
    big = os.path.getsize(path) > 25 * 1024 * 1024
    values_wb = openpyxl.load_workbook(path, read_only=big, data_only=True)
    formulas_wb = None if big else openpyxl.load_workbook(path, read_only=False, data_only=False)
    try:
        ws = values_wb[sheet]
        fws = formulas_wb[sheet] if formulas_wb else None
        max_row = ws.max_row or 0
        max_col = min(ws.max_column or 0, col_limit)
        start = row_offset + 1
        end = min(max_row, row_offset + row_limit)
        rows = []
        if end >= start and max_col:
            for r_idx, row in enumerate(ws.iter_rows(min_row=start, max_row=end, max_col=max_col), start=start):
                cells = []
                for c_idx, cell in enumerate(row, start=1):
                    v = cell.value
                    entry: dict[str, Any] = {"v": jsonable(v)}
                    fmt = getattr(cell, "number_format", "General")
                    if v is not None and fmt and fmt != "General":
                        entry["f"] = fmt
                    if fws is not None:
                        fv = fws.cell(row=r_idx, column=c_idx).value
                        if isinstance(fv, str) and fv.startswith("="):
                            entry["formula"] = fv
                    if not big:
                        style = _cell_style(cell)
                        if style:
                            entry["s"] = style
                    cells.append(entry)
                rows.append(cells)
        merged = []
        if not big and hasattr(ws, "merged_cells"):
            for rng in ws.merged_cells.ranges:
                merged.append({"r1": rng.min_row - 1, "c1": rng.min_col - 1, "r2": rng.max_row - 1, "c2": rng.max_col - 1})
        widths = {}
        if not big:
            for idx in range(1, max_col + 1):
                dim = ws.column_dimensions.get(get_column_letter(idx))
                if dim is not None and dim.width:
                    widths[idx - 1] = dim.width
        return {"sheet": sheet, "rowOffset": row_offset, "rows": rows, "maxRow": max_row, "maxColumn": ws.max_column or 0,
                "merged": merged, "columnWidths": widths, "readOnlyMode": big}
    finally:
        values_wb.close()
        if formulas_wb:
            formulas_wb.close()


def _cell_style(cell) -> dict | None:
    s: dict[str, Any] = {}
    font = getattr(cell, "font", None)
    if font is not None:
        if font.b:
            s["b"] = True
        if font.i:
            s["i"] = True
        if font.u:
            s["u"] = True
        color = getattr(font.color, "rgb", None) if font.color is not None else None
        if isinstance(color, str) and len(color) == 8 and color not in ("FF000000",):
            s["color"] = "#" + color[2:]
    fill = getattr(cell, "fill", None)
    if fill is not None and getattr(fill, "fill_type", None) == "solid":
        rgb = getattr(fill.fgColor, "rgb", None)
        if isinstance(rgb, str) and len(rgb) == 8 and rgb not in ("00000000",):
            s["bg"] = "#" + rgb[2:]
    align = getattr(cell, "alignment", None)
    if align is not None and align.horizontal in ("center", "right", "left"):
        s["align"] = align.horizontal
    return s or None


def _xls_range(path: str, sheet: str, row_offset: int, row_limit: int, col_limit: int) -> dict:
    import xlrd
    book = xlrd.open_workbook(path, formatting_info=True)
    sh = book.sheet_by_name(sheet)
    rows = []
    for r in range(row_offset, min(sh.nrows, row_offset + row_limit)):
        rows.append([{"v": jsonable(_xls_value(book, sh.cell(r, c)))} for c in range(min(sh.ncols, col_limit))])
    merged = [{"r1": a, "r2": b - 1, "c1": c, "c2": d - 1} for a, b, c, d in getattr(sh, "merged_cells", [])]
    return {"sheet": sheet, "rowOffset": row_offset, "rows": rows, "maxRow": sh.nrows, "maxColumn": sh.ncols,
            "merged": merged, "columnWidths": {}, "readOnlyMode": False}


def m_db_tables(path: str) -> list[dict]:
    if ext_of(path) == "duckdb":
        con = duckdb.connect(path, read_only=True)
        try:
            tables = con.execute(
                "SELECT table_schema, table_name, table_type FROM information_schema.tables ORDER BY 1, 2"
            ).fetchall()
            out = []
            for schema, name, ttype in tables:
                full = f"{q(schema)}.{q(name)}" if schema != "main" else q(name)
                cols = con.execute(f"DESCRIBE SELECT * FROM {full}").fetchall()
                count = con.execute(f"SELECT count(*) FROM {full}").fetchall()[0][0]
                out.append({"name": name if schema == "main" else f"{schema}.{name}", "type": "view" if "VIEW" in ttype else "table",
                            "rows": count, "columns": [{"name": c[0], "type": c[1], "kind": kind_of(c[1])} for c in cols]})
            return out
        finally:
            con.close()
    con = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        con.execute("PRAGMA query_only = ON")
        objs = con.execute(
            "SELECT name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name"
        ).fetchall()
        out = []
        for name, ttype in objs:
            cols = con.execute(f"PRAGMA table_info({q(name)})").fetchall()
            try:
                count = con.execute(f"SELECT count(*) FROM {q(name)}").fetchone()[0]
            except Exception:
                count = None
            out.append({"name": name, "type": ttype, "rows": count,
                        "columns": [{"name": c[1], "type": c[2] or "", "kind": kind_of(c[2] or "VARCHAR"), "pk": bool(c[5])} for c in cols]})
        return out
    finally:
        con.close()


def m_db_query(path: str, sql: str, limit: int = 500) -> dict:
    """Run a read-only query against a sqlite/duckdb file."""
    limit = max(1, min(int(limit), 5000))
    if ext_of(path) == "duckdb":
        con = duckdb.connect(path, read_only=True)
        try:
            cur = con.execute(sql)
            cols = [d[0] for d in cur.description] if cur.description else []
            rows = cur.fetchall()[:limit] if cols else []
        finally:
            con.close()
    else:
        con = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
        try:
            con.execute("PRAGMA query_only = ON")
            cur = con.execute(sql)
            cols = [d[0] for d in cur.description] if cur.description else []
            rows = cur.fetchmany(limit) if cols else []
        finally:
            con.close()
    return {"columns": [{"name": c, "type": "", "kind": "other"} for c in cols],
            "rows": [[jsonable(v) for v in r] for r in rows], "truncated": len(rows) >= limit}


METHODS = {
    "describe": m_describe,
    "info": m_info,
    "rows": m_rows,
    "profile": m_profile,
    "column": m_column,
    "excel_sheets": m_excel_sheets,
    "excel_range": m_excel_range,
    "db_tables": m_db_tables,
    "db_query": m_db_query,
}


def handle(line: str) -> dict:
    req = json.loads(line)
    rid = req.get("id")
    try:
        fn = METHODS[req["method"]]
        with _lock:
            result = fn(**(req.get("params") or {}))
        return {"id": rid, "result": result}
    except Exception as exc:
        return {"id": rid, "error": f"{type(exc).__name__}: {exc}", "trace": traceback.format_exc(limit=3)}


def main() -> None:
    sys.stdout.write(json.dumps({"ready": True, "duckdb": duckdb.__version__}) + "\n")
    sys.stdout.flush()
    for line in sys.stdin:
        if not line.strip():
            continue
        sys.stdout.write(json.dumps(handle(line), default=str) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
