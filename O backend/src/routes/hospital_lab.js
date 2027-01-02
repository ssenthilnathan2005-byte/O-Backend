"use strict";
const { logAccess } = require("../services/audit");
const express = require("express");
const { pool } = require("../db/init");
const { requireAuth } = require("../middleware/auth");
const { requirePerm, requireAnyPerm } = require("./permissions");
const { randomBytes } = require("crypto");
function nanoid(n=10) { return randomBytes(n).toString("hex").slice(0,n); }
const router = express.Router();

function adminOnly(req, res, next) {
  if (req.user.role !== "hospital_admin" && req.user.role !== "admin")
    return res.status(403).json({ error: "Forbidden" });
  next();
}

pool.query(`
  CREATE TABLE IF NOT EXISTS hospital_lab_tests (
    id           TEXT PRIMARY KEY,
    hospital_id  TEXT NOT NULL,
    name         TEXT NOT NULL,
    category     TEXT DEFAULT 'general',
    sample_type  TEXT DEFAULT 'blood',
    report_hours INTEGER DEFAULT 24,
    price        REAL DEFAULT 0,
    is_active    INTEGER NOT NULL DEFAULT 1,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS hospital_lab_orders (
    id           TEXT PRIMARY KEY,
    hospital_id  TEXT NOT NULL,
    patient_name TEXT NOT NULL,
    patient_id   TEXT,
    doctor_id    TEXT,
    doctor_name  TEXT,
    booking_id   TEXT,
    test_id      TEXT NOT NULL REFERENCES hospital_lab_tests(id) ON DELETE CASCADE,
    test_name    TEXT NOT NULL,
    status       TEXT NOT NULL DEFAULT 'ordered'
                 CHECK(status IN ('ordered','sample_collected','processing','report_ready','cancelled')),
    priority     TEXT NOT NULL DEFAULT 'normal' CHECK(priority IN ('normal','urgent')),
    notes        TEXT,
    report_url   TEXT,
    result_value TEXT,
    ordered_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS idx_hlab_tests_hospital ON hospital_lab_tests(hospital_id);
  CREATE INDEX IF NOT EXISTS idx_hlab_orders_hospital ON hospital_lab_orders(hospital_id);
  CREATE INDEX IF NOT EXISTS idx_hlab_orders_status ON hospital_lab_orders(status);
  ALTER TABLE hospital_lab_orders ADD COLUMN IF NOT EXISTS inward_id TEXT;
  ALTER TABLE hospital_lab_orders ADD COLUMN IF NOT EXISTS amount NUMERIC(12,2);
  ALTER TABLE hospital_lab_orders ADD COLUMN IF NOT EXISTS ipd_bill_item_id TEXT;
  ALTER TABLE hospital_lab_orders ADD COLUMN IF NOT EXISTS billed_by TEXT;
  CREATE INDEX IF NOT EXISTS idx_hlab_orders_inward ON hospital_lab_orders(inward_id);
`).catch(e => console.warn("[hospital_lab] migration:", e.message));

// ── Tests CRUD ────────────────────────────────────────────────────────────────
router.get("/tests", requireAuth, requireAnyPerm("lab", "billing"), async (req, res) => {
  try {
    const hospitalId = req.user.role === "admin" ? req.query.hospitalId : req.user.hospitalId;
    const { rows } = await pool.query(
      `SELECT * FROM hospital_lab_tests WHERE hospital_id=$1 ORDER BY category, name ASC`, [hospitalId]);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post("/tests", requireAuth, adminOnly, async (req, res) => {
  try {
    const hospitalId = req.user.role === "admin" ? req.body.hospitalId : req.user.hospitalId;
    const { name, category, sampleType, reportHours, price } = req.body;
    if (!name) return res.status(400).json({ error: "name required" });
    const id = `hlt_${nanoid(10)}`;
    const { rows } = await pool.query(
      `INSERT INTO hospital_lab_tests (id, hospital_id, name, category, sample_type, report_hours, price)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [id, hospitalId, name, category||"general", sampleType||"blood", reportHours||24, price||0]);
    logAccess(req, { action: "lab.test_created", resourceType: "lab_test", resourceId: String(rows[0].id) });
    res.status(201).json(rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.delete("/tests/:id", requireAuth, adminOnly, async (req, res) => {
  try {
    const hospitalId = req.user.role === "admin" ? req.query.hospitalId : req.user.hospitalId;
    await pool.query(`DELETE FROM hospital_lab_tests WHERE id=$1 AND hospital_id=$2`, [req.params.id, hospitalId]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Orders ────────────────────────────────────────────────────────────────────
router.get("/orders", requireAuth, requireAnyPerm("lab", "billing"), async (req, res) => {
  try {
    const hospitalId = req.user.role === "admin" ? req.query.hospitalId : req.user.hospitalId;
    const { status } = req.query;
    const { rows } = await pool.query(
      `SELECT * FROM hospital_lab_orders WHERE hospital_id=$1 ${status ? "AND status=$2" : ""}
       ORDER BY ordered_at DESC`,
      status ? [hospitalId, status] : [hospitalId]);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post("/orders", requireAuth, requirePerm("lab"), async (req, res) => {
  try {
    const hospitalId = req.user.role === "admin" ? req.body.hospitalId : req.user.hospitalId;
    const { bookingId, testId, priority, notes } = req.body;
    let { doctorId, doctorName } = req.body;
    const uhid = String(req.body.uhid || "").trim().toUpperCase();
    const bad = (code, error) => res.status(code).json({ error });
    if (!hospitalId || !testId) return bad(400, "testId required");
    if (!uhid) return bad(400, "Patient UHID is required");
    const test = (await pool.query("SELECT name FROM hospital_lab_tests WHERE id=$1 AND hospital_id=$2 AND is_active=1", [testId, hospitalId])).rows[0];
    if (!test) return bad(404, "Test not found in this hospital");
    const patient = (await pool.query("SELECT id, name FROM users WHERE uhid=$1 AND role='patient'", [uhid])).rows[0];
    if (!patient) return bad(404, "No patient found with that UHID");
    if (bookingId) {
      const bk = (await pool.query("SELECT b.doctor_id FROM bookings b JOIN doctors d ON d.id=b.doctor_id WHERE b.id=$1 AND d.hospital_id=$2 AND b.patient_id=$3", [bookingId, hospitalId, patient.id])).rows[0];
      if (!bk) return bad(400, "Booking does not match this patient and hospital");
      if (doctorId && doctorId !== bk.doctor_id) return bad(400, "Doctor does not match the booking");
      doctorId = bk.doctor_id;
    }
    if (doctorId) {
      const doc = (await pool.query("SELECT name FROM doctors WHERE id=$1 AND hospital_id=$2", [doctorId, hospitalId])).rows[0];
      if (!doc) return bad(400, "Doctor is not in this hospital");
      doctorName = doc.name;
    }
    const dupPatientId = patient.id, patientName = patient.name, testName = test.name;
    const dup = await findLabDuplicate(pool, { patientId: dupPatientId, testId });
    if (dup) return res.status(409).json({ error: "This patient has already booked this test.", code: "DUPLICATE_LAB_BOOKING" });
    const id = `hlo_${nanoid(10)}`;
    const { rows } = await pool.query(
      `INSERT INTO hospital_lab_orders
         (id, hospital_id, patient_name, patient_id, doctor_id, doctor_name, booking_id, test_id, test_name, priority, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [id, hospitalId, patientName, dupPatientId, doctorId||null, doctorName||null,
       bookingId||null, testId, testName, priority||"normal", notes||null]);
    logAccess(req, { action: "lab.order_created", resourceType: "lab_order", resourceId: String(rows[0].id) });
    res.status(201).json(rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.patch("/orders/:id", requireAuth, adminOnly, async (req, res) => {
  try {
    const hospitalId = req.user.role === "admin" ? req.body.hospitalId : req.user.hospitalId;
    const { status, resultValue, reportUrl, notes } = req.body;
    const before = await pool.query("SELECT status FROM hospital_lab_orders WHERE id=$1 AND hospital_id=$2", [req.params.id, hospitalId]);
    const { rows } = await pool.query(
      `UPDATE hospital_lab_orders SET
         status=COALESCE($1, status),
         result_value=COALESCE($2, result_value),
         report_url=COALESCE($3, report_url),
         notes=COALESCE($4, notes),
         updated_at=now()
       WHERE id=$5 AND hospital_id=$6 RETURNING *`,
      [status||null, resultValue||null, reportUrl||null, notes||null, req.params.id, hospitalId]);
    if (!rows.length) return res.status(404).json({ error: "Not found" });
    if (rows[0].status === "cancelled" && rows[0].ipd_bill_item_id) {
      await pool.query(
        "DELETE FROM ipd_bill_items WHERE id=$1 AND inward_id IN (SELECT id FROM inward_patients WHERE id=$2 AND status='admitted')",
        [rows[0].ipd_bill_item_id, rows[0].inward_id]);
    }
    if (before.rows[0] && before.rows[0].status !== rows[0].status) hlQueue.onStatusChanged(rows[0]).catch(() => {});
    res.json(rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

const hlQueue = require("../services/hospitalLabQueue");
const { findLabDuplicate } = require("../db/labDuplicate");
module.exports = router;
