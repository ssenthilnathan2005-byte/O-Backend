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
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

module.exports = { ensureDirectoryTable };
