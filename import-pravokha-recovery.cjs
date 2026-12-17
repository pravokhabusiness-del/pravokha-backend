require("dotenv").config();
const fs = require("fs");
const mysql = require("mysql2/promise");

const quoteId = value => "`" + value.replace(/`/g, "``") + "`";

function convertDateValue(value, dataType, field) {
  if (value === null || value === undefined || value === "") return value;

  const isNumericTimestamp =
    (typeof value === "number" && Number.isFinite(value)) ||
    (typeof value === "string" && /^\d{10,14}$/.test(value.trim()));

  if (!isNumericTimestamp) return value;

  let n = Number(value);
  if (Math.abs(n) < 1e11) n *= 1000;

  const date = new Date(n);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid timestamp in ${field}`);
  }

  const iso = date.toISOString();

  if (dataType === "date") return iso.slice(0, 10);
  if (dataType === "time") return iso.slice(11, 23);
  if (dataType === "datetime" || dataType === "timestamp") {
    return iso.slice(0, 23).replace("T", " ");
  }

  return value;
}

async function main() {
  const exportPath = "prisma/pravokha-recovery-export.json";
  const data = JSON.parse(fs.readFileSync(exportPath, "utf8"));
  const url = new URL(process.env.DATABASE_URL);

  if (url.pathname.replace("/", "") !== "pravokha_local") {
    throw new Error("Safety stop: destination is not pravokha_local.");
  }

  const expectedTables = Object.keys(data.tables);
  const expectedRecords = expectedTables.reduce(
    (sum, table) => sum + data.tables[table].rows.length, 0
  );

  if (expectedTables.length !== 37 || expectedRecords !== 101) {
    throw new Error("Safety stop: export totals do not match the validated totals.");
  }

  const db = await mysql.createConnection({
    host: url.hostname,
    port: Number(url.port || 3306),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: "pravokha_local"
  });

  let transactionStarted = false;
  let foreignKeysDisabled = false;

  try {
    const [tableRows] = await db.query(
      "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?",
      ["pravokha_local"]
    );

    const destinationTables = tableRows.map(r => r.TABLE_NAME);
    const missingTables = expectedTables.filter(t => !destinationTables.includes(t));

    if (missingTables.length) {
      throw new Error("Missing destination tables: " + missingTables.join(", "));
    }

    // Refuse to write if ANY destination table already contains data.
    for (const table of destinationTables) {
      const [countRows] = await db.query(
        `SELECT COUNT(*) AS n FROM ${quoteId(table)}`
      );
      if (Number(countRows[0].n) !== 0) {
        throw new Error(`Safety stop: ${table} is not empty. No import performed.`);
      }
    }

    const columnMetadata = new Map();

    for (const [table, info] of Object.entries(data.tables)) {
      const [cols] = await db.query(
        "SELECT COLUMN_NAME, DATA_TYPE FROM information_schema.COLUMNS " +
        "WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?",
        ["pravokha_local", table]
      );

      const colMap = new Map(cols.map(c => [c.COLUMN_NAME, c]));
      const missing = info.columns.filter(c => !colMap.has(c));

      if (missing.length) {
        throw new Error(`Column mismatch in ${table}: ${missing.join(", ")}`);
      }

      columnMetadata.set(table, colMap);
    }

    await db.query("SET SESSION FOREIGN_KEY_CHECKS = 0");
    foreignKeysDisabled = true;

    await db.beginTransaction();
    transactionStarted = true;

    let imported = 0;

    for (const [table, info] of Object.entries(data.tables)) {
      if (!info.rows.length) continue;

      const colMap = columnMetadata.get(table);
      const columns = info.columns.map(quoteId).join(", ");
      const placeholders = info.columns.map(() => "?").join(", ");
      const sql = `INSERT INTO ${quoteId(table)} (${columns}) VALUES (${placeholders})`;

      for (const row of info.rows) {
        const values = info.columns.map(column => {
          let value = row[column];
          const meta = colMap.get(column);

          if (
            value &&
            typeof value === "object" &&
            typeof value.__sqlite_blob_base64__ === "string"
          ) {
            return Buffer.from(value.__sqlite_blob_base64__, "base64");
          }

          if (
            ["datetime", "timestamp", "date", "time"].includes(meta.DATA_TYPE)
          ) {
            value = convertDateValue(value, meta.DATA_TYPE, `${table}.${column}`);
          }

          return value === undefined ? null : value;
        });

        await db.execute(sql, values);
        imported++;
      }

      console.log(`Inserted ${info.rows.length} record(s) into ${table}`);
    }

    if (imported !== expectedRecords) {
      throw new Error(`Expected ${expectedRecords} records but inserted ${imported}`);
    }

    // Confirm every table has the expected number of rows.
    for (const [table, info] of Object.entries(data.tables)) {
      const [rows] = await db.query(
        `SELECT COUNT(*) AS n FROM ${quoteId(table)}`
      );

      if (Number(rows[0].n) !== info.rows.length) {
        throw new Error(`Record count mismatch in ${table}`);
      }
    }

    // Verify all foreign-key references point to existing parent records.
    const [foreignKeys] = await db.query(
      "SELECT TABLE_NAME, COLUMN_NAME, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME " +
      "FROM information_schema.KEY_COLUMN_USAGE " +
      "WHERE TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME IS NOT NULL",
      ["pravokha_local"]
    );

    for (const fk of foreignKeys) {
      const child = quoteId(fk.TABLE_NAME);
      const childCol = quoteId(fk.COLUMN_NAME);
      const parent = quoteId(fk.REFERENCED_TABLE_NAME);
      const parentCol = quoteId(fk.REFERENCED_COLUMN_NAME);

      const [result] = await db.query(
        `SELECT COUNT(*) AS n FROM ${child} c ` +
        `LEFT JOIN ${parent} p ON c.${childCol} = p.${parentCol} ` +
        `WHERE c.${childCol} IS NOT NULL AND p.${parentCol} IS NULL`
      );

      if (Number(result[0].n) !== 0) {
        throw new Error(`Foreign-key validation failed: ${fk.TABLE_NAME}.${fk.COLUMN_NAME}`);
      }
    }

    await db.query("SET SESSION FOREIGN_KEY_CHECKS = 1");
    foreignKeysDisabled = false;

    await db.commit();
    transactionStarted = false;

    console.log("");
    console.log("IMPORT RESULT: SUCCESS");
    console.log("Records imported:", imported);
    console.log("Destination tables:", destinationTables.length);
    console.log("Foreign-key constraints checked:", foreignKeys.length);
    console.log("Record counts: PASS");
    console.log("Foreign-key checks: PASS");
    console.log("Destination: pravokha_local");
  } catch (err) {
    if (transactionStarted) {
      try {
        await db.rollback();
        console.log("Transaction rolled back.");
      } catch {
        console.log("WARNING: Rollback could not be confirmed. Do not retry until we inspect the database.");
      }
    }

    console.error("IMPORT STOPPED:", err.message);
    process.exitCode = 1;
  } finally {
    if (foreignKeysDisabled) {
      try {
        await db.query("SET SESSION FOREIGN_KEY_CHECKS = 1");
      } catch {
        console.error("Warning: could not reset session foreign-key checks.");
      }
    }
    await db.end();
  }
}

main().catch(err => {
  console.error("Import failed:", err.message);
  process.exitCode = 1;
});
