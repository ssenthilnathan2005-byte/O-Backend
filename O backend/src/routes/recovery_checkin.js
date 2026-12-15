"use strict";
// Recovery check-in (independent module): 3 days after a completed consultation the patient
// gets a push + pop-up "How are you feeling now?". Own table, own routes, own scheduler.
// Patient: GET /pending, POST /:bookingId/respond, POST /:bookingId/snooze, POST /:bookingId/book-again
const express = require("express");
const { pool } = require("../db/init");
const { requireAuth } = require("../middleware/auth");

const router = express.Router();
const FIRST_DELAY_HOURS = 72;   // 3 days after the consultation is completed
const SNOOZE_HOURS = 48;        // "Ask again in 2 days"
const MAX_SNOOZES = 5;          // safety cap so a patient is never asked forever
const SCAN_EVERY_MS = 5 * 60 * 1000;
const ANSWERS = { good: "recovered", partial: "partial", none: "no_improvement" };

let ready = null;
function ensureTable() {
  if (!ready) {
    ready = pool.query(`
      CREATE TABLE IF NOT EXISTS recovery_checkins (
        id            TEXT PRIMARY KEY,
        booking_id    TEXT NOT NULL UNIQUE REFERENCES bookings(id) ON DELETE CASCADE,
        patient_id    TEXT NOT NULL,
        doctor_name   TEXT,
        hospital_id   TEXT,
        hospital_name TEXT,
        status        TEXT NOT NULL DEFAULT 'scheduled'
                      CHECK (status IN ('scheduled','snoozed','recovered','closed')),
        last_answer   TEXT,
        due_at        TIMESTAMPTZ NOT NULL,
        pushed_due    TIMESTAMPTZ,
        snooze_count  INTEGER NOT NULL DEFAULT 0,
        created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_recovery_due ON recovery_checkins(status, due_at);
      CREATE INDEX IF NOT EXISTS idx_recovery_patient ON recovery_checkins(patient_id, status);
    `).catch((e) => { ready = null; throw e; });
  }
  return ready;
}

const newId = () => `rc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const istDate = (offsetDays = 0) =>
  new Date(Date.now() + 19800000 + offsetDays * 86400000).toISOString().slice(0, 10);

function patientOnly(req, res, next) {
  if (req.user.role !== "patient") return res.status(403).json({ error: "Patients only" });
  next();
}

// ---- Scheduler (runs inside this module; nothing else needs to call it) ---------------
async function scanOnce() {
  await ensureTable();
  // 1) Pick up consultations that are now completed and not scheduled yet.
  //    Only recent ones (yesterday or later), so old history is never back-filled.
  await pool.query(
    `INSERT INTO recovery_checkins (id, booking_id, patient_id, doctor_name, hospital_id, hospital_name, due_at)
     SELECT 'rc_' || b.id, b.id, b.patient_id, b.doctor_name, d.hospital_id, h.name,
            now() + interval '${FIRST_DELAY_HOURS} hours'
       FROM bookings b
       JOIN doctors d ON d.id = b.doctor_id
       LEFT JOIN hospitals h ON h.id = d.hospital_id
      WHERE b.status = 'completed' AND b.date >= $1
        AND NOT EXISTS (SELECT 1 FROM recovery_checkins r WHERE r.booking_id = b.id)
     ON CONFLICT DO NOTHING`,
    [istDate(-1)]
  );
  // 2) Claim due reminders atomically (one push per due time), then notify.
  const { rows } = await pool.query(
    `UPDATE recovery_checkins SET pushed_due = due_at
      WHERE status IN ('scheduled','snoozed') AND due_at <= now()
        AND pushed_due IS DISTINCT FROM due_at
      RETURNING booking_id, patient_id, doctor_name`
  );
  if (!rows.length) return;
  let sendPushToPatient = null;
  try { ({ sendPushToPatient } = require("../services/push")); } catch (_) { /* push optional */ }
  for (const r of rows) {
    if (!sendPushToPatient) break;
    try {
      await sendPushToPatient(r.patient_id, {
        title: "How are you feeling now?",
        body: r.doctor_name
          ? `Tell us how you are recovering after your visit with ${r.doctor_name}.`
          : "Tell us how you are recovering after your recent visit.",
        data: { type: "recovery_checkin", bookingId: r.booking_id, link: "/" },
      });
    } catch (e) { console.error("[recovery] push:", e.message); }
  }
}

if (!global.__recoveryCheckinTimer) {
  const run = () => scanOnce().catch((e) => console.error("[recovery] scan:", e.message));
  global.__recoveryCheckinTimer = setInterval(run, SCAN_EVERY_MS);
  if (global.__recoveryCheckinTimer.unref) global.__recoveryCheckinTimer.unref();
  setTimeout(run, 20000); // first scan shortly after server start
}

router.use(requireAuth);

// ---- Patient: the check-in waiting for an answer ---------------------------------------
router.get("/pending", patientOnly, async (req, res) => {
  try {
    await ensureTable();
    const { rows } = await pool.query(
      `SELECT booking_id, doctor_name, hospital_id, hospital_name, last_answer, snooze_count
         FROM recovery_checkins
        WHERE patient_id = $1 AND status IN ('scheduled','snoozed') AND due_at <= now()
        ORDER BY due_at ASC LIMIT 1`,
      [req.user.id]
    );
    const r = rows[0];
    if (!r) return res.json({ pending: null });
    res.json({
      pending: {
        bookingId: r.booking_id, doctorName: r.doctor_name || "", hospitalId: r.hospital_id || "",
        hospitalName: r.hospital_name || "", lastAnswer: r.last_answer || null,
        canSnooze: Number(r.snooze_count) < MAX_SNOOZES,
      },
    });
  } catch (e) {
    console.error("[recovery] pending:", e.message);
    res.status(500).json({ error: "Could not load check-in" });
  }
});

// ---- Patient: "How are you feeling now?" answer ----------------------------------------
router.post("/:bookingId/respond", patientOnly, async (req, res) => {
  try {
    await ensureTable();
    const answer = String(req.body.answer || "");
    if (!ANSWERS[answer]) return res.status(400).json({ error: "Invalid answer" });
    const good = answer === "good";
    const { rowCount } = await pool.query(
      `UPDATE recovery_checkins
          SET last_answer = $3::text, status = CASE WHEN $4::boolean THEN 'recovered' ELSE status END, updated_at = now()
        WHERE booking_id = $1 AND patient_id = $2 AND status IN ('scheduled','snoozed')`,
      [req.params.bookingId, req.user.id, ANSWERS[answer], good]
    );
    if (!rowCount) return res.status(404).json({ error: "Check-in not found" });
    res.json({ success: true, closed: good });
  } catch (e) {
    console.error("[recovery] respond:", e.message);
    res.status(500).json({ error: "Could not save answer" });
  }
});

// ---- Patient: "Ask again in 2 days" -------------------------------------------------------
router.post("/:bookingId/snooze", patientOnly, async (req, res) => {
  try {
    await ensureTable();
    const { rowCount } = await pool.query(
      `UPDATE recovery_checkins
          SET status = 'snoozed', snooze_count = snooze_count + 1,
              due_at = now() + interval '${SNOOZE_HOURS} hours', updated_at = now()
        WHERE booking_id = $1 AND patient_id = $2 AND status IN ('scheduled','snoozed')
          AND snooze_count < ${MAX_SNOOZES}`,
      [req.params.bookingId, req.user.id]
    );
    if (!rowCount) return res.status(404).json({ error: "Check-in not found" });
    res.json({ success: true });
  } catch (e) {
    console.error("[recovery] snooze:", e.message);
    res.status(500).json({ error: "Could not set reminder" });
  }
});

// ---- Patient: "Book Again" (closes the reminder, frontend opens the hospital page) -----
router.post("/:bookingId/book-again", patientOnly, async (req, res) => {
  try {
    await ensureTable();
    const { rowCount } = await pool.query(
      `UPDATE recovery_checkins SET status = 'closed', updated_at = now()
        WHERE booking_id = $1 AND patient_id = $2 AND status IN ('scheduled','snoozed')`,
      [req.params.bookingId, req.user.id]
    );
    if (!rowCount) return res.status(404).json({ error: "Check-in not found" });
    res.json({ success: true });
  } catch (e) {
    console.error("[recovery] book-again:", e.message);
    res.status(500).json({ error: "Could not close check-in" });
  }
});

module.exports = router;