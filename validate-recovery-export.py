import json
import os

path = "prisma/pravokha-recovery-export.json"

with open(path, "r", encoding="utf-8") as f:
    data = json.load(f)

tables = data.get("tables", {})
total = sum(len(info.get("rows", [])) for info in tables.values())
populated = sum(1 for info in tables.values() if info.get("rows"))

print("JSON readable:", "YES")
print("Tables exported:", len(tables))
print("Populated tables:", populated)
print("Total records:", total)
print("File size:", os.path.getsize(path), "bytes")

if len(tables) != 37 or total != 101 or populated != 14:
    raise SystemExit("VALIDATION FAILED - do not import yet.")

for name, info in tables.items():
    columns = info.get("columns", [])
    for row in info.get("rows", []):
        if set(row.keys()) != set(columns):
            raise SystemExit("Column mismatch in table: " + name)

print("Column consistency: PASS")
print("EXPORT VALIDATION: PASS")
