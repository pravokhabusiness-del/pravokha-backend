import sqlite3

db = sqlite3.connect("prisma/dev.db")

print("Integrity:", db.execute("PRAGMA integrity_check").fetchone()[0])

tables = db.execute(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
).fetchall()

print("Total tables:", len(tables))

populated = 0
for (table,) in tables:
    sql = 'SELECT COUNT(*) FROM "' + table.replace('"', '""') + '"'
    if db.execute(sql).fetchone()[0] > 0:
        populated += 1

print("Populated tables:", populated)
db.close()
