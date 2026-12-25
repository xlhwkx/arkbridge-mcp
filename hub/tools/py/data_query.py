
import sys, os, json, base64, sqlite3, re
try:
    import duckdb
except ImportError:
    print("__HUB_JSON__:" + json.dumps({"ok": False, "error": "Python package duckdb is not installed. Run: uv pip install duckdb"}))
    sys.exit(0)

req = json.loads(base64.b64decode(sys.argv[1]).decode("utf-8"))
sql = req["sql"]
bindings = req.get("bindings", [])
max_rows = max(1, min(500, int(req.get("maxRows", 100))))
fmt = req.get("format", "markdown")

def fmt_val(v):
    if v is None:
        return ""
    if isinstance(v, (dict, list)):
        return json.dumps(v, ensure_ascii=False, default=str)
    s = str(v)
    return s.replace("\r", " ").replace("\n", " ")

con = duckdb.connect(":memory:")
loaded_tables = []
try:
    for item in bindings:
        alias = item["alias"]
        fp = item["path"]
        ext = os.path.splitext(fp)[1].lower()
        q_alias = '"' + alias.replace('"', '""') + '"'
        if ext in (".csv", ".tsv"):
            con.execute(f"CREATE TABLE {q_alias} AS SELECT * FROM read_csv_auto(?, ignore_errors=true)", [fp])
            loaded_tables.append(alias)
        elif ext in (".jsonl", ".ndjson", ".json"):
            con.execute(f"CREATE TABLE {q_alias} AS SELECT * FROM read_json_auto(?, ignore_errors=true)", [fp])
            loaded_tables.append(alias)
        elif ext == ".parquet":
            con.execute(f"CREATE TABLE {q_alias} AS SELECT * FROM read_parquet(?)", [fp])
            loaded_tables.append(alias)
        elif ext in (".sqlite", ".sqlite3", ".db"):
            uri = "file:" + fp.replace("\\", "/") + "?mode=ro"
            scon = sqlite3.connect(uri, uri=True)
            try:
                cur = scon.cursor()
                tbls = [r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").fetchall()]
                for tname in tbls[:25]:
                    safe_t = re.sub(r"[^a-zA-Z0-9_]", "_", tname)
                    target_name = alias if (len(tbls) == 1 and alias != "data") else (f"{alias}_{safe_t}" if len(bindings) > 1 else safe_t)
                    qt = '"' + target_name.replace('"', '""') + '"'
                    src_q = '"' + tname.replace('"', '""') + '"'
                    cols_info = cur.execute(f"PRAGMA table_info({src_q})").fetchall()
                    if not cols_info:
                        continue
                    col_defs = ", ".join('"' + c[1].replace('"', '""') + '" VARCHAR' for c in cols_info)
                    con.execute(f"CREATE TABLE {qt} ({col_defs})")
                    rows_sq = cur.execute(f"SELECT * FROM {src_q} LIMIT 50000").fetchall()
                    if rows_sq:
                        placeholders = ", ".join(["?"] * len(cols_info))
                        con.executemany(f"INSERT INTO {qt} VALUES ({placeholders})", [[None if x is None else str(x) for x in r] for r in rows_sq])
                    loaded_tables.append(target_name)
            finally:
                scon.close()
        else:
            con.execute(f"CREATE TABLE {q_alias} AS SELECT * FROM read_csv_auto(?, ignore_errors=true)", [fp])
            loaded_tables.append(alias)

    # HARD SANDBOX LOCK: disable ALL filesystem/network/extension access before running user SQL!
    con.execute("SET enable_external_access = false")

    cur = con.execute(sql)
    cols = [d[0] for d in (cur.description or [])]
    fetched = cur.fetchmany(max_rows + 1)
    truncated = len(fetched) > max_rows
    rows = fetched[:max_rows]

    if fmt == "json":
        json_rows = [{cols[i]: (r[i] if isinstance(r[i], (int, float, bool)) or r[i] is None else str(r[i])) for i in range(len(cols))} for r in rows]
        out = {
            "ok": True,
            "tables": loaded_tables,
            "columns": cols,
            "rowCount": len(rows),
            "truncated": truncated,
            "rows": json_rows
        }
    else:
        lines = []
        if cols:
            lines.append("| " + " | ".join(str(c).replace("|", "\\|") for c in cols) + " |")
            lines.append("| " + " | ".join(["---"] * len(cols)) + " |")
            for r in rows:
                lines.append("| " + " | ".join(fmt_val(v).replace("|", "\\|")[:180] for v in r) + " |")
        out = {
            "ok": True,
            "tables": loaded_tables,
            "columns": cols,
            "rowCount": len(rows),
            "truncated": truncated,
            "markdown": "\n".join(lines) if lines else "(0 rows)"
        }
except Exception as e:
    out = {"ok": False, "error": str(e), "tables": loaded_tables}
finally:
    try:
        con.close()
    except Exception:
        pass

print("__HUB_JSON__:" + json.dumps(out, ensure_ascii=False, default=str))
