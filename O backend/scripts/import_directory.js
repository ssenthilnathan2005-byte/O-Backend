"use strict";
// Usage:  node scripts/import_directory.js <file.csv>            (preview only)
//         node scripts/import_directory.js <file.csv> --apply    (writes to the database)
const fs = require("fs");
const { rowsFromCsv } = require("../src/services/directoryImport");

async function main() {
  const file = process.argv[2];
  if (!file) throw new Error("Give the CSV file path");
  const { rows, stats } = rowsFromCsv(fs.readFileSync(file, "utf8"));
  console.log("Rows in file:", stats.total);
  console.log("Tamil Nadu:", stats.tamilNadu, "| duplicates skipped:", stats.duplicates, "| to import:", rows.length);
  console.log("Without district:", stats.noDistrict, "| without valid location:", stats.noCoords);
  console.log("Sample:", rows.slice(0, 3));
  if (!process.argv.includes("--apply")) return console.log("\nPreview only. Nothing was written. Add --apply to import.");
  if (!rows.length) return console.log("Nothing to import.");

  const { pool } = require("../src/db/init");
  const { ensureDirectoryTable } = require("../src/db/directory");
  const cols = ["id", "name", "district", "address", "pincode", "phone", "ownership", "category", "lat", "lng"];
  const client = await (async () => { await ensureDirectoryTable(); return pool.connect(); })();
  try {
    await client.query("BEGIN");
    for (let i = 0; i < rows.length; i += 500) {
      const params = [];
      const values = rows.slice(i, i + 500)
        .map((r) => "(" + cols.map((c) => "$" + params.push(r[c])).join(",") + ",'data.gov.in')").join(",");
      // linked_hospital_id is never overwritten, so re-importing keeps your links.
      await client.query(
        `INSERT INTO directory_hospitals (${cols.join(",")}, source) VALUES ${values}
         ON CONFLICT (id) DO UPDATE SET ${cols.slice(1).map((c) => `${c} = EXCLUDED.${c}`).join(", ")}, updated_at = now()`,
        params);
    }
    await client.query("COMMIT");
    console.log("Imported", rows.length, "hospitals.");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
    await pool.end();
  }
}
main().catch((e) => { console.error(e.message); process.exit(1); });
