require("dotenv").config();
const fs = require("fs");
const mysql = require("mysql2/promise");

async function main() {
  const exportData = JSON.parse(
    fs.readFileSync("prisma/pravokha-recovery-export.json", "utf8")
  );

  const url = new URL(process.env.DATABASE_URL);
  if (url.pathname.replace("/", "") !== "pravokha_local") {
    throw new Error("Safety stop: DATABASE_URL is not pointing to pravokha_local.");
  }

  const db = await mysql.createConnection({
    host: url.hostname,
    port: Number(url.port || 3306),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: "pravokha_local"
  });

  try {
    const [tableRows] = await db.query(
      "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?",
      ["pravokha_local"]
    );

    const destinationTables = new Set(tableRows.map(r => r.TABLE_NAME));
    const missingTables = [];
    const columnIssues = [];

    for (const [table, info] of Object.entries(exportData.tables)) {
      if (!destinationTables.has(table)) {
        missingTables.push(table);
        continue;
      }

      const [columns] = await db.query(
        "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?",
        ["pravokha_local", table]
      );

      const destinationColumns = new Set(columns.map(c => c.COLUMN_NAME));
      const missing = info.columns.filter(c => !destinationColumns.has(c));
      if (missing.length) {
        columnIssues.push({ table, missing });
      }
    }

    const [foreignKeys] = await db.query(
      "SELECT TABLE_NAME, COLUMN_NAME, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME " +
      "FROM information_schema.KEY_COLUMN_USAGE " +
      "WHERE TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME IS NOT NULL",
      ["pravokha_local"]
    );

    console.log("Destination database: pravokha_local");
    console.log("MySQL tables:", destinationTables.size);
    console.log("Export tables:", Object.keys(exportData.tables).length);
    console.log("Missing export tables:", missingTables.length ? missingTables : "NONE");
    console.log("Missing columns:", columnIssues.length ? columnIssues : "NONE");
    console.log("MySQL foreign-key constraints:", foreignKeys.length);

    if (missingTables.length || columnIssues.length) {
      console.log("SCHEMA CHECK: STOP — issues need review.");
    } else {
      console.log("SCHEMA CHECK: PASS");
    }
  } finally {
    await db.end();
  }
}

main().catch(err => {
  console.error("Check failed:", err.message);
  process.exitCode = 1;
});
