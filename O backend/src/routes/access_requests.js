"use strict";
// Patient "I cannot log in" help requests: public form -> admin Access Requests inbox.
const express = require("express");
const rateLimit = require("express-rate-limit");
const { pool } = require("../db/init");
const { requireAdmin } = require("../middleware/auth");

const router = express.Router();
const STATUSES = ["new", "contacted", "closed"];

let ready = null;
function ensureTable() {
  if (!ready) {
    ready = pool.query(`
      CREATE TABLE IF NOT EXISTS access_requests (
        id         TEXT PRIMARY KEY,
        name       TEXT NOT NULL,
        uhid       TEXT NOT NULL DEFAULT '',
        contact    TEXT NOT NULL,
        message    TEXT,
        status     TEXT NOT NULL DEFAULT 'new',
        notes      TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`).catch((e) => { ready = null; throw e; });
  }
  return ready;
}

const submitLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  message: { error: "Too many requests. Please try again later." },
  skip: (req) => req.method === "OPTIONS",
  keyGenerator: (req) => req.headers["cf-connecting-ip"] || req.ip || "unknown",
});

// Public: a patient asks support for help getting back in.
// Always answers the same way, so it never reveals whether a UHID exists.
router.post("/", submitLimiter, async (req, res) => {
  const ok = () => res.json({ ok: true });
  try {
    const b = req.body || {};
    if (b.website) return ok(); // honeypot field, real users leave it empty
    const name = String(b.name || "").trim().slice(0, 80);
    let digits = String(b.contact || "").replace(/\D/g, "");
    if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
    if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
    const uhidRaw = String(b.uhid || "").trim().toUpperCase();
    const uhid = /^DB\d{2,}$/.test(uhidRaw) ? uhidRaw : "";
    const message = String(b.message || "").trim().slice(0, 300);
    if (!name) return res.status(400).json({ error: "Please enter your name." });
    if (!/^[6-9]\d{9}$/.test(digits)) {
      return res.status(400).json({ error: "Please enter a valid 10-digit mobile number." });
    }
    await ensureTable();
    const dup = await pool.query(
      "SELECT id FROM access_requests WHERE status='new' AND contact=$1 AND created_at > now() - interval '24 hours' LIMIT 1",
      [digits]
    );
    if (!dup.rows[0]) {
      await pool.query(
        "INSERT INTO access_requests (id, name, uhid, contact, message) VALUES ($1,$2,$3,$4,$5)",
        ["ar_" + require("crypto").randomUUID(), name, uhid, digits, message || null]
      );
    }
    return ok();
  } catch (err) {
    console.error("[access-requests submit]", err.message);
    return res.status(500).json({ error: "Could not send your request. Please try again." });
  }
});

// Admin: list requests, with the matching patient account when the UHID exists.
router.get("/", requireAdmin, async (req, res) => {
  try {
    await ensureTable();
    const status = String(req.query.status || "");
    const filtered = STATUSES.includes(status);
    const { rows } = await pool.query(
      `SELECT r.id, r.name, r.uhid, r.contact, r.message, r.status, r.notes, r.created_at,
              u.id AS patient_id, u.name AS patient_name, u.email AS patient_email, u.phone AS patient_phone
         FROM access_requests r
         LEFT JOIN users u ON r.uhid <> '' AND UPPER(u.uhid) = r.uhid AND u.role = 'patient'
        ${filtered ? "WHERE r.status = $1" : ""}
        ORDER BY r.created_at DESC
        LIMIT 300`,
      filtered ? [status] : []
    );
    const c = await pool.query("SELECT status, COUNT(*)::int AS n FROM access_requests GROUP BY status");
    const counts = { new: 0, contacted: 0, closed: 0 };
    c.rows.forEach((r) => { if (r.status in counts) counts[r.status] = r.n; });
    res.json({
      counts,
      requests: rows.map((r) => ({
        id: r.id,
        name: r.name,
        uhid: r.uhid,
        contact: r.contact,
        message: r.message,
        status: r.status,
        notes: r.notes,
        createdAt: r.created_at,
        patient: r.patient_id
          ? { id: r.patient_id, name: r.patient_name, email: r.patient_email, phone: r.patient_phone }
          : null,
      })),
    });
  } catch (err) {
    console.error("[access-requests list]", err.message);
    res.status(500).json({ error: err.message });
  }
});

// Admin: change status or private notes.
router.patch("/:id", requireAdmin, async (req, res) => {
  try {
    await ensureTable();
    const b = req.body || {};
    if (b.status !== undefined && !STATUSES.includes(b.status)) {
      return res.status(400).json({ error: "Invalid status" });
    }
    const notes = b.notes === undefined ? null : String(b.notes).slice(0, 1500);
    const r = await pool.query(
      "UPDATE access_requests SET status=COALESCE($2,status), notes=COALESCE($3,notes), updated_at=now() WHERE id=$1 RETURNING id",
      [req.params.id, b.status === undefined ? null : b.status, notes]
    );
    if (!r.rowCount) return res.status(404).json({ error: "Not found" });
    res.json({ ok: true });
  } catch (err) {
    console.error("[access-requests update]", err.message);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
