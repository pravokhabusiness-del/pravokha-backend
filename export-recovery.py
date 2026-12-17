import sqlite3
import json
import base64
import os

source = "prisma/dev.db"
output = "prisma/pravokha-recovery-export.json"

if os.path.exists(output):
    raise SystemExit(
        "Export already exists. Stopping to avoid overwriting it: " + output
    )

db = sqlite3.connect(source)
db.row_factory = sqlite3.Row

tables = db.execute("""
    SELECT name FROM sqlite_master
    WHERE type='table' AND name NOT LIKE 'sqlite_%'
    ORDER BY name
""").fetchall()

export = {"source": "dev.db", "tables": {}}
total = 0

def convert(value):
    if isinstance(value, bytes):
        return {"__sqlite_blob_base64__": base64.b64encode(value).decode("ascii")}
    return value

for (table,) in tables:
    rows = db.execute(
        'SELECT * FROM "' + table.replace('"', '""') + '"'
    ).fetchall()

    export["tables"][table] = {
        "columns": [column[1] for column in db.execute(
            'PRAGMA table_info("' + table.replace('"', '""') + '")'
        ).fetchall()],
        "rows": [
            {key: convert(value) for key, value in dict(row).items()}
            for row in rows
        ]
    }
    total += len(rows)

db.close()

with open(output, "w", encoding="utf-8") as file:
    json.dump(export, file, ensure_ascii=False, separators=(",", ":"))

print("Export created:", output)
print("Tables exported:", len(export["tables"]))
print("Records exported:", total)
print("Export size:", os.path.getsize(output), "bytes")
