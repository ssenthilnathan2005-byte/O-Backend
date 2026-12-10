"use strict";
// Patient hospital reviews: stars (compulsory) + optional text after a completed consultation.
// Patient: GET /pending, POST /, POST /:bookingId/skip, POST /:bookingId/remind-later
// Founder (admin/cto): GET /founder/summary, GET /founder/hospital/:id
const express = require("express");
const { pool } = require("../db/init");
const { requireAuth } = require("../middleware/auth");

const router = express.Router();
const MAX_SNOOZE = 3;      // "Remind me later" can be used this many times per consultation
const SNOOZE_HOURS = 24;   // gap before the dialog comes back
const LOOKBACK_DAYS = 45;  // only ask about consultations booked in the last N days

let ready = null;
function ensureTable() {
  if (!ready) {
    ready = pool.query(`
      CREATE TABLE IF NOT EXISTS hospital_reviews (
        id           TEXT PRIMARY KEY,
        booking_id   TEXT NOT NULL UNIQUE REFERENCES bookings(id) ON DELETE CASCADE,
        patient_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        hospital_id  TEXT NOT NULL REFERENCES hospitals(id) ON DELETE CASCADE,
        doctor_id    TEXT,
        doctor_name  TEXT,
        rating       INTEGER CHECK (rating BETWEEN 1 AND 5),
        comment      TEXT,
        status       TEXT NOT NULL DEFAULT 'snoozed' CHECK (status IN ('submitted','skipped','snoozed')),
        remind_at    TIMESTAMPTZ,
        remind_count INTEGER NOT NULL DEFAULT 0,
        created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_hospital_reviews_hospital ON hospital_reviews(hospital_id, status);
      CREATE INDEX IF NOT EXISTS idx_hospital_reviews_patient ON hospital_reviews(patient_id);
    `).catch((e) => { ready = null; throw e; });
  }
  return ready;
}

const newId = () => `rv_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

function patientOnly(req, res, next) {
  if (req.user.role !== "patient") return res.status(403).json({ error: "Patients only" });
  next();
}
function founderOnly(req, res, next) {
  if (req.user.role === "admin" || req.user.role === "cto") return next();
  return res.status(403).json({ error: "Founder access only" });
}

// A completed booking that belongs to this patient, with its hospital.
async function ownCompletedBooking(bookingId, userId) {
  const { rows } = await pool.query(
    `SELECT b.id, b.doctor_id, b.doctor_name, d.hospital_id
       FROM bookings b JOIN doctors d ON d.id = b.doctor_id
      WHERE b.id = $1 AND b.patient_id = $2 AND b.status = 'completed'`,
    [bookingId, userId]
  );
  return rows[0] || null;
}

router.use(requireAuth);

// -- Patient: the next consultation waiting for a review ---------------------
router.get("/pending", patientOnly, async (req, res) => {
  try {
    await ensureTable();
    const { rows } = await pool.query(
      `SELECT b.id AS booking_id, b.doctor_name, b.date, h.id AS hospital_id, h.name AS hospital_name,
              COALESCE(r.remind_count, 0) AS remind_count
         FROM bookings b
         JOIN doctors d ON d.id = b.doctor_id
         JOIN hospitals h ON h.id = d.hospital_id
         LEFT JOIN hospital_reviews r ON r.booking_id = b.id
        WHERE b.patient_id = $1 AND b.status = 'completed'
          AND b.created_at > now() - interval '${LOOKBACK_DAYS} days'
          AND (r.id IS NULL OR (r.status = 'snoozed' AND r.remind_at <= now()))
        ORDER BY b.created_at DESC
        LIMIT 1`,
      [req.user.id]
    );
    const r = rows[0];
    if (!r) return res.json({ pending: null });
    res.json({
      pending: {
        bookingId: r.booking_id, hospitalId: r.hospital_id, hospitalName: r.hospital_name,
        doctorName: r.doctor_name, date: r.date,
        remindCount: Number(r.remind_count), canRemind: Number(r.remind_count) < MAX_SNOOZE,
      },
    });
  } catch (e) {
    console.error("[reviews] pending:", e.message);
    res.status(500).json({ error: "Could not load review" });
  }
});

// -- Patient: submit (stars compulsory, text optional) -----------------------
router.post("/", patientOnly, async (req, res) => {
  try {
    await ensureTable();
    const bookingId = String(req.body.bookingId || "");
    const rating = Number(req.body.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5)
      return res.status(400).json({ error: "Star rating (1 to 5) is required" });
    const comment = String(req.body.comment || "").replace(/\s+/g, " ").trim().slice(0, 500) || null;
    const b = await ownCompletedBooking(bookingId, req.user.id);
    if (!b) return res.status(404).json({ error: "Consultation not found" });
    const { rows } = await pool.query(
      `INSERT INTO hospital_reviews (id, booking_id, patient_id, hospital_id, doctor_id, doctor_name, rating, comment, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'submitted')
       ON CONFLICT (booking_id) DO UPDATE
         SET rating = EXCLUDED.rating, comment = EXCLUDED.comment, status = 'submitted',
             remind_at = NULL, updated_at = now()
         WHERE hospital_reviews.status <> 'submitted'
       RETURNING id`,
      [newId(), b.id, req.user.id, b.hospital_id, b.doctor_id, b.doctor_name, rating, comment]
    );
    if (!rows[0]) return res.status(409).json({ error: "You have already reviewed this consultation" });
    res.json({ success: true });
  } catch (e) {
    console.error("[reviews] submit:", e.message);
    res.status(500).json({ error: "Could not save review" });
  }
});

// -- Patient: skip (never ask again for this consultation) -------------------
router.post("/:bookingId/skip", patientOnly, async (req, res) => {
  try {
    await ensureTable();
    const b = await ownCompletedBooking(req.params.bookingId, req.user.id);
    if (!b) return res.status(404).json({ error: "Consultation not found" });
    await pool.query(
      `INSERT INTO hospital_reviews (id, booking_id, patient_id, hospital_id, doctor_id, doctor_name, status)
       VALUES ($1,$2,$3,$4,$5,$6,'skipped')
       ON CONFLICT (booking_id) DO UPDATE SET status = 'skipped', remind_at = NULL, updated_at = now()
         WHERE hospital_reviews.status <> 'submitted'`,
      [newId(), b.id, req.user.id, b.hospital_id, b.doctor_id, b.doctor_name]
    );
    res.json({ success: true });
  } catch (e) {
    console.error("[reviews] skip:", e.message);
    res.status(500).json({ error: "Could not skip" });
  }
});

// -- Patient: remind me later (24h, up to MAX_SNOOZE times, then it is skipped)
router.post("/:bookingId/remind-later", patientOnly, async (req, res) => {
  try {
    await ensureTable();
    const b = await ownCompletedBooking(req.params.bookingId, req.user.id);
    if (!b) return res.status(404).json({ error: "Consultation not found" });
    await pool.query(
      `INSERT INTO hospital_reviews (id, booking_id, patient_id, hospital_id, doctor_id, doctor_name, status, remind_at, remind_count)
       VALUES ($1,$2,$3,$4,$5,$6,'snoozed', now() + interval '${SNOOZE_HOURS} hours', 1)
       ON CONFLICT (booking_id) DO UPDATE
         SET remind_count = hospital_reviews.remind_count + 1,
             status = CASE WHEN hospital_reviews.remind_count >= ${MAX_SNOOZE} THEN 'skipped' ELSE 'snoozed' END,
             remind_at = now() + interval '${SNOOZE_HOURS} hours',
             updated_at = now()
         WHERE hospital_reviews.status <> 'submitted'`,
      [newId(), b.id, req.user.id, b.hospital_id, b.doctor_id, b.doctor_name]
    );
    res.json({ success: true });
  } catch (e) {
    console.error("[reviews] remind-later:", e.message);
    res.status(500).json({ error: "Could not set reminder" });
  }
});

// -- Founder: per-hospital rating summary -------------------------------------
router.get("/founder/summary", founderOnly, async (_req, res) => {
  try {
    await ensureTable();
    const { rows } = await pool.query(
      `SELECT h.id, h.name, h.area,
              COUNT(r.id) FILTER (WHERE r.status = 'submitted')                  AS total,
              ROUND(AVG(r.rating) FILTER (WHERE r.status = 'submitted'), 2)      AS avg,
              COUNT(r.id) FILTER (WHERE r.status = 'submitted' AND r.rating = 5) AS s5,
              COUNT(r.id) FILTER (WHERE r.status = 'submitted' AND r.rating = 4) AS s4,
              COUNT(r.id) FILTER (WHERE r.status = 'submitted' AND r.rating = 3) AS s3,
              COUNT(r.id) FILTER (WHERE r.status = 'submitted' AND r.rating = 2) AS s2,
              COUNT(r.id) FILTER (WHERE r.status = 'submitted' AND r.rating = 1) AS s1
         FROM hospitals h
         LEFT JOIN hospital_reviews r ON r.hospital_id = h.id
        GROUP BY h.id, h.name, h.area
        ORDER BY total DESC, h.name ASC`
    );
    const hospitals = rows.map((r) => ({
      id: r.id, name: r.name, area: r.area || "",
      total: Number(r.total), average: r.avg === null ? 0 : Number(r.avg),
      stars: { 5: Number(r.s5), 4: Number(r.s4), 3: Number(r.s3), 2: Number(r.s2), 1: Number(r.s1) },
    }));
    const totalReviews = hospitals.reduce((a, h) => a + h.total, 0);
    const weighted = hospitals.reduce((a, h) => a + h.average * h.total, 0);
    res.json({
      overall: {
        totalReviews,
        average: totalReviews ? Math.round((weighted / totalReviews) * 100) / 100 : 0,
        hospitalsReviewed: hospitals.filter((h) => h.total > 0).length,
      },
      hospitals,
    });
  } catch (e) {
    console.error("[reviews] founder summary:", e.message);
    res.status(500).json({ error: "Could not load ratings" });
  }
});

// -- Founder: reviews (with comments) of one hospital -------------------------
router.get("/founder/hospital/:id", founderOnly, async (req, res) => {
  try {
    await ensureTable();
    const { rows } = await pool.query(
      `SELECT r.id, r.rating, r.comment, r.doctor_name, r.created_at,
              split_part(COALESCE(NULLIF(u.name, ''), 'Patient'), ' ', 1) AS patient
         FROM hospital_reviews r
         LEFT JOIN users u ON u.id = r.patient_id
        WHERE r.hospital_id = $1 AND r.status = 'submitted'
        ORDER BY r.created_at DESC
        LIMIT 200`,
      [req.params.id]
    );
    res.json({
      reviews: rows.map((r) => ({
        id: r.id, rating: Number(r.rating), comment: r.comment || "",
        doctorName: r.doctor_name || "", patient: r.patient, createdAt: r.created_at,
      })),
    });
  } catch (e) {
    console.error("[reviews] founder hospital:", e.message);
    res.status(500).json({ error: "Could not load reviews" });
  }
});

module.exports = router;