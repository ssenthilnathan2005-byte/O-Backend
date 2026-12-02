"use strict";
// Doctor session leave: shared helper. Table is created on first use (no init.js change needed).
const { pool } = require("../db/init");

const ready = pool.query(`CREATE TABLE IF NOT EXISTS doctor_leaves (
  id          TEXT PRIMARY KEY,
  doctor_id   TEXT NOT NULL,
  date        TEXT NOT NULL,
  session     TEXT NOT NULL,
  reason      TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (doctor_id, date, session)
)`).then(() => pool.query("CREATE INDEX IF NOT EXISTS idx_doctor_leaves_doc ON doctor_leaves(doctor_id, date)"))
  .catch((e) => console.error("[doctor_leaves] table init failed:", e.message));

// Throws a 409 if the doctor is on leave (or the session was cancelled) for this date + session.
async function assertSessionNotOnLeave(q, doctorId, date, session) {
  await ready;
  const db = q || pool;
  const l = await db.query("SELECT 1 FROM doctor_leaves WHERE doctor_id=$1 AND date=$2 AND session=$3 LIMIT 1", [doctorId, String(date), String(session)]);
  if (l.rows.length) throw Object.assign(new Error("The doctor is on leave for this session. Please choose another session."), { status: 409, code: "DOCTOR_ON_LEAVE" });
  const key = `${doctorId}_${date}_${session}`;
  const c = await db.query("SELECT cancelled_keys FROM token_states WHERE session_id='__cancelled__'");
  if (c.rows[0]) {
    let keys = []; try { keys = JSON.parse(c.rows[0].cancelled_keys || "[]"); } catch (_) {}
    if (keys.includes(key)) throw Object.assign(new Error("This session has been cancelled. Please choose another session."), { status: 409, code: "SESSION_CANCELLED" });
  }
}

// Leave keys "date|session" for the given doctors, today onwards (used by front office).
async function leaveKeysByDoctor(doctorIds, fromDate) {
  await ready;
  const { rows } = await pool.query("SELECT doctor_id, date, session FROM doctor_leaves WHERE date >= $1 AND doctor_id = ANY($2)", [fromDate, doctorIds]);
  const out = {};
  for (const r of rows) (out[r.doctor_id] = out[r.doctor_id] || []).push(r.date + "|" + r.session);
  return out;
}

module.exports = { ready, assertSessionNotOnLeave, leaveKeysByDoctor };
