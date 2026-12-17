require("dotenv").config();
const fs = require("fs");
const mysql = require("mysql2/promise");

async function main() {
  const data = JSON.parse(
    fs.readFileSync("prisma/pravokha-recovery-export.json", "utf8")
  );
  const url = new URL(process.env.DATABASE_URL);

  if (url.pathname.replace("/", "") !== "pravokha_local") {
    throw new Error("Safety stop: wrong database.");
  }

  const db = await mysql.createConnection({
    host: url.hostname,
    port: Number(url.port || 3306),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: "pravokha_local"
  });

  try {
    const issues = [];

    for (const [table, info] of Object.entries(data.tables)) {
      if (!info.rows.length) continue;

      const [cols] = await db.query(
        "SELECT COLUMN_NAME, DATA_TYPE FROM information_schema.COLUMNS " +
        "WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?",
        ["pravokha_local", table]
      );

      for (const col of cols) {
        if (!["datetime", "timestamp", "date", "time"].includes(col.DATA_TYPE)) continue;

        for (const row of info.rows) {
          const value = row[col.COLUMN_NAME];
          if (value === null || value === undefined || value === "") continue;

          const numericTimestamp =
            (typeof value === "number" && Number.isFinite(value)) ||
            (typeof value === "string" && /^\d{12,14}$/.test(value.trim()));

          if (numericTimestamp) {
            const n = Number(value);
            const milliseconds = Math.abs(n) >= 1e11 ? n : n * 1000;
            const date = new Date(milliseconds);

            issues.push({
              field: `${table}.${col.COLUMN_NAME}`,
              original: String(value),
              possibleDate: Number.isNaN(date.getTime())
                ? "UNRECOGNIZED"
                : date.toISOString()
            });
          } else if (typeof value === "string" && !Number.isNaN(Date.parse(value))) {
            // Already a date-like string; no change needed based on this check.
          } else {
            issues.push({
              field: `${table}.${col.COLUMN_NAME}`,
              original: String(value).slice(0, 50),
              possibleDate: "REVIEW"
            });
          }
        }
      }
    }

    console.log("Date/time values requiring review:", issues.length);
    for (const issue of issues) console.log(issue);
    console.log("Diagnostic only: no database records changed.");
  } finally {
    await db.end();
  }
}

main().catch(err => {
  console.error("Diagnostic failed:", err.message);
  process.exitCode = 1;
});
