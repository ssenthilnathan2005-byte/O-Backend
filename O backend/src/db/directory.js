"use strict";
// Additive schema for the directory. Safe to run many times.
const { pool } = require("./init");

let ready = null;
function ensureDirectoryTable() {
  if (!ready) {
    ready = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS directory_hospitals (
          id                 TEXT PRIMARY KEY,
          name               TEXT NOT NULL,
          district           TEXT,
          address            TEXT,
          pincode            TEXT,
          phone              TEXT,
          ownership          TEXT,
          category           TEXT,
          lat                DOUBLE PRECISION,
          lng                DOUBLE PRECISION,
          source             TEXT NOT NULL,
          linked_hospital_id TEXT REFERENCES hospitals(id) ON DELETE SET NULL,
          created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
        )`);
      await pool.query("CREATE INDEX IF NOT EXISTS idx_directory_district ON directory_hospitals(district)");
      await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS idx_directory_linked ON directory_hospitals(linked_hospital_id) WHERE linked_hospital_id IS NOT NULL");
      await pool.query("ALTER TABLE directory_hospitals ADD COLUMN IF NOT EXISTS loc_approx BOOLEAN NOT NULL DEFAULT false");
      // Rows with no GPS get the middle point of their pincode (approximate).
      try {
        const pins = JSON.parse(require("fs").readFileSync(require("path").join(__dirname, "../services/pincodes_tn.json"), "utf8"));
        const keys = Object.keys(pins);
        await pool.query(
          `UPDATE directory_hospitals x SET lat = p.lat, lng = p.lng, loc_approx = true
             FROM unnest($1::text[], $2::float8[], $3::float8[]) AS p(pin, lat, lng)
            WHERE x.pincode = p.pin AND x.lat IS NULL AND x.source = 'data.gov.in'`,
          [keys, keys.map((k) => pins[k][0]), keys.map((k) => pins[k][1])]);
      } catch (e) { console.error("[directory] pincode locations:", e.message); }
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

module.exports = { ensureDirectoryTable };
