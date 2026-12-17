import sqlite3

db = sqlite3.connect("prisma/dev.db")
tables = db.execute(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
).fetchall()

print("POPULATED TABLES AND RECORD COUNTS")
total = 0

for (table,) in tables:
    count = db.execute(
        'SELECT COUNT(*) FROM "' + table.replace('"', '""') + '"'
    ).fetchone()[0]

    if count:
        print(f"{table}: {count}")
        total += count

print("TOTAL RECORDS:", total)
db.close()
