require("dotenv").config();
const fs = require("fs");
const mysql = require("mysql2/promise");

const quoteId = value => "`" + value.replace(/`/g, "``") + "`";

async function main() {
  const data = JSON.parse(
    fs.readFileSync("prisma/pravokha-recovery-export.json", "utf8")
  );
  const url = new URL(process.env.DATABASE_URL);

  if (url.pathname.replace("/", "") !== "pravokha_local") {
    throw new Error("Safety stop: destination is not pravokha_local.");
  }

  const db = await mysql.createConnection({
    host: url.hostname,
    port: Number(url.port || 3306),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: "pravokha_local"
  });

  try {
    let expectedTotal = 0;
    let actualTotal = 0;
    const mismatches = [];

    for (const [table, info] of Object.entries(data.tables)) {
      const expected = info.rows.length;
      expectedTotal += expected;

      const [rows] = await db.query(
        `SELECT COUNT(*) AS n FROM ${quoteId(table)}`
      );
      const actual = Number(rows[0].n);
      actualTotal += actual;

      if (expected !== actual) {
        mismatches.push(`${table}: expected ${expected}, found ${actual}`);
      }
    }

    const summaries = {};
    for (const table of ["users", "vendors", "categories", "products"]) {
      const [rows] = await db.query(
        `SELECT COUNT(*) AS n FROM ${quoteId(table)}`
      );
      summaries[table] = Number(rows[0].n);
    }

    console.log("Database: pravokha_local");
    console.log("Tables verified:", Object.keys(data.tables).length);
    console.log("Expected records:", expectedTotal);
    console.log("Actual records in recovered tables:", actualTotal);
    console.log("Key table counts:", summaries);
    console.log("Count mismatches:", mismatches.length ? mismatches : "NONE");

    if (expectedTotal !== 101 || actualTotal !== 101 || mismatches.length) {
      throw new Error("VERIFICATION FAILED");
    }

    console.log("POST-IMPORT VERIFICATION: PASS");
  } finally {
    await db.end();
  }
}

main().catch(err => {
  console.error("Verification failed:", err.message);
  process.exitCode = 1;
});
