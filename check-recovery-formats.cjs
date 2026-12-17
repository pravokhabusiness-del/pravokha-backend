require("dotenv").config();
const fs = require("fs");
const mysql = require("mysql2/promise");

async function main() {
  const data = JSON.parse(
    fs.readFileSync("prisma/pravokha-recovery-export.json", "utf8")
  );

  const url = new URL(process.env.DATABASE_URL);
  if (url.pathname.replace("/", "") !== "pravokha_local") {
    throw new Error("Safety stop: wrong destination database.");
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
        "SELECT COLUMN_NAME, DATA_TYPE, COLUMN_TYPE, IS_NULLABLE " +
        "FROM information_schema.COLUMNS " +
        "WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?",
        ["pravokha_local", table]
      );

      const target = new Map(cols.map(c => [c.COLUMN_NAME, c]));

      for (const col of info.columns) {
        const meta = target.get(col);
        if (!meta) continue;

        const values = info.rows.map(r => r[col]).filter(v => v !== null && v !== undefined);
        const sourceTypes = [...new Set(values.map(v =>
          v && typeof v === "object" && v.__sqlite_blob_base64__
            ? "BLOB"
            : Array.isArray(v) ? "array" : typeof v
        ))];

        if (["datetime", "timestamp", "date", "time"].includes(meta.DATA_TYPE)) {
          const examples = values
            .filter(v => typeof v === "string")
            .slice(0, 2)
            .map(v => v.length > 40 ? v.slice(0, 40) + "..." : v);

          if (examples.length) {
            console.log(`${table}.${col} [${meta.DATA_TYPE}] examples: ${examples.join(" | ")}`);
          }
        }

        if (meta.DATA_TYPE === "json") {
          for (const value of values) {
            if (typeof value !== "string") continue;
            try {
              JSON.parse(value);
            } catch {
              issues.push(`${table}.${col}: invalid JSON value`);
              break;
            }
          }
        }

        if (["tinyint", "smallint", "mediumint", "int", "bigint", "decimal", "float", "double"].includes(meta.DATA_TYPE)) {
          const bad = values.some(v =>
            typeof v === "string" && v.trim() !== "" && !Number.isFinite(Number(v))
          );
          if (bad) issues.push(`${table}.${col}: non-numeric value for numeric column`);
        }

        if (!["datetime", "timestamp", "date", "time"].includes(meta.DATA_TYPE) &&
            !["json"].includes(meta.DATA_TYPE) &&
            sourceTypes.includes("object") &&
            !sourceTypes.includes("BLOB")) {
          issues.push(`${table}.${col}: unexpected object value`);
        }
      }
    }

    console.log("Data-format issues:", issues.length ? issues : "NONE");
    console.log("FORMAT CHECK:", issues.length ? "REVIEW REQUIRED" : "PASS");
  } finally {
    await db.end();
  }
}

main().catch(err => {
  console.error("Check failed:", err.message);
  process.exitCode = 1;
});
