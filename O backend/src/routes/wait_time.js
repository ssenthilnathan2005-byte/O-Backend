// Live wait-time estimate: GET /api/doctors/:id/wait?date=YYYY-MM-DD&session=morning[&token=12]
const router = require("express").Router();
const { pool } = require("../db/init");

const MIN_SAMPLES = 3;   // below this, fall back to the next source
const MIN_SECONDS = 60;  // shorter = accidental double tap
const MAX_SECONDS = 1800; // longer = break or forgotten queue

async function recentAverage(where, params, limit) {
  const { rows } = await pool.query(
    `SELECT AVG(secs) AS avg, COUNT(*) AS n FROM (
       SELECT EXTRACT(EPOCH FROM (consult_ended_at - consult_started_at)) AS secs
       FROM bookings
       WHERE ${where} AND consult_started_at IS NOT NULL AND consult_ended_at IS NOT NULL
         AND EXTRACT(EPOCH FROM (consult_ended_at - consult_started_at)) BETWEEN ${MIN_SECONDS} AND ${MAX_SECONDS}
       ORDER BY consult_ended_at DESC LIMIT ${limit}
     ) t`,
    params
  );
  return Number(rows[0].n) >= MIN_SAMPLES ? Number(rows[0].avg) / 60 : null;
}

// 1) this session, 2) doctor's last 30 days, 3) the time the doctor set
async function averageMinutes(doctorId, sessionId, setMinutes) {
  let avg = await recentAverage("session_id=$1", [sessionId], 10);
  if (avg !== null) return { avg, basedOn: "session" };
  avg = await recentAverage("doctor_id=$1 AND consult_ended_at > now() - interval '30 days'", [doctorId], 30);
  if (avg !== null) return { avg, basedOn: "history" };
  return { avg: Number(setMinutes) || 5, basedOn: "default" };
}

router.get("/:id/wait", async (req, res) => {
  try {
    const doctorId = req.params.id;
    const { date, session, token } = req.query;
    if (!date || !session) return res.status(400).json({ error: "date and session are required" });
    const sessionId = `${doctorId}_${date}_${session}`;

    const doc = (await pool.query("SELECT avg_minutes_per_patient FROM doctors WHERE id=$1", [doctorId])).rows[0];
    if (!doc) return res.status(404).json({ error: "Doctor not found" });

    const { avg, basedOn } = await averageMinutes(doctorId, sessionId, doc.avg_minutes_per_patient);

    const state = (await pool.query(
      "SELECT current_token, next_token, is_closed FROM token_states WHERE session_id=$1", [sessionId]
    )).rows[0] || {};
    const current = state.current_token ?? null;

    const waiting = (await pool.query(
      "SELECT token_number FROM bookings WHERE session_id=$1 AND status='confirmed'", [sessionId]
    )).rows.map((r) => r.token_number).filter((n) => n !== current);

    let ahead = waiting.length; // someone booking now
    if (token !== undefined) {
      const mine = Number(token);
      if (mine === current) ahead = 0;
      else if (!waiting.includes(mine)) return res.status(404).json({ error: "Token is not waiting" });
      else if (mine === state.next_token) ahead = 0;
      else ahead = waiting.filter((n) => n === state.next_token || n < mine).length;
    }

    // Time left for the patient now inside
    let remaining = 0;
    if (current !== null && Number(token) !== current) {
      const row = (await pool.query(
        `SELECT EXTRACT(EPOCH FROM (now() - consult_started_at)) AS secs FROM bookings
         WHERE session_id=$1 AND token_number=$2 AND consult_started_at IS NOT NULL
           AND consult_ended_at IS NULL LIMIT 1`,
        [sessionId, current]
      )).rows[0];
      if (row) remaining = Math.max(avg - Number(row.secs) / 60, 1);
    }

    const closed = state.is_closed === 1;
    res.json({
      doctorId,
      avgMinutes: Math.round(avg * 10) / 10,
      patientsAhead: ahead,
      waitMinutes: closed ? null : Math.round(remaining + ahead * avg),
      started: current !== null,
      closed,
      basedOn,
    });
  } catch (err) {
    console.error("[wait GET]", err.message);
    res.status(500).json({ error: "Could not calculate wait time" });
  }
});

router.averageMinutes = averageMinutes;
module.exports = router;
