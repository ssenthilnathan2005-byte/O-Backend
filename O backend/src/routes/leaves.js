"use strict";
// Doctor leave for a session.
//   GET    /api/leaves/me                  doctor: upcoming leaves
//   GET    /api/leaves/doctor/:doctorId    anyone logged in: upcoming leaves of one doctor
//   GET    /api/leaves/hospital/:hospitalId  hospital admin / admin / front office / lab / staff of that hospital
//   POST   /api/leaves                     doctor: mark leave {date, session, reason, confirm}
//   DELETE /api/leaves/:id                 doctor: take the leave back
// Marking leave also writes the existing "cancelled session" key, so every screen that already
// hides cancelled sessions (patient booking, doctor, admin) hides it with no extra work.
const express = require("express");
const crypto = require("crypto");
const { pool } = require("../db/init");
const { requireAuth } = require("../middleware/auth");
const { broadcast } = require("../services/ws");
const { sendPushToBooking } = require("../services/push");
const { ready } = require("../services/sessionLeave");
const { refundBooking } = require("./payments");

const router = express.Router();
const SENTINEL = "__cancelled__";
const SESSIONS = ["morning", "afternoon", "evening"];
const todayIST = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
const dayMs = (iso) => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10));
const MAX_DAYS_AHEAD = 120;
const fail = (status, error, extra) => Object.assign(new Error(error), { status, extra });

function doctorSelf(req, res, next) {
  requireAuth(req, res, () => {
    if (req.user.role !== "doctor" || !req.user.doctorId) return res.status(403).json({ error: "Only the doctor can manage their leave." });
    next();
  });
}

function doctorSessions(raw) {
  if (Array.isArray(raw)) return raw;
  try { const j = JSON.parse(raw); if (Array.isArray(j)) return j; } catch (_) {}
  return String(raw || "").split(",").map((s) => s.trim()).filter(Boolean);
}

async function setCancelledKey(client, key, on) {
  const { rows } = await client.query("SELECT cancelled_keys FROM token_states WHERE session_id=$1 FOR UPDATE", [SENTINEL]);
  if (!rows[0]) {
    if (!on) return;
    await client.query(
      "INSERT INTO token_states (session_id, doctor_id, date, session, cancelled_keys) VALUES ($1,'','','morning',$2) ON CONFLICT (session_id) DO NOTHING",
      [SENTINEL, JSON.stringify([key])]);
    return;
  }
  let keys = []; try { keys = JSON.parse(rows[0].cancelled_keys || "[]"); } catch (_) {}
  keys = on ? (keys.includes(key) ? keys : keys.concat(key)) : keys.filter((k) => k !== key);
  await client.query("UPDATE token_states SET cancelled_keys=$1 WHERE session_id=$2", [JSON.stringify(keys), SENTINEL]);
}

function bustCache() { try { require("./tokens").bustCancelledCache(); } catch (_) {} }

const rowOut = (r) => ({ id: r.id, doctorId: r.doctor_id, date: r.date, session: r.session, reason: r.reason || null, bookings: Number(r.bookings || 0), createdAt: r.created_at });

const LIST_SQL = `SELECT l.*, (SELECT COUNT(*) FROM bookings b WHERE b.session_id = l.doctor_id || '_' || l.date || '_' || l.session AND b.status='confirmed') AS bookings
                    FROM doctor_leaves l`;

router.get("/me", doctorSelf, async (req, res) => {
  try {
    await ready;
    const { rows } = await pool.query(LIST_SQL + " WHERE l.doctor_id=$1 AND l.date >= $2 ORDER BY l.date, l.session", [req.user.doctorId, todayIST()]);
    res.json({ leaves: rows.map(rowOut) });
  } catch (e) { console.error("[leaves me]", e.message); res.status(500).json({ error: "Could not load leaves" }); }
});

router.get("/doctor/:doctorId", requireAuth, async (req, res) => {
  try {
    await ready;
    const { rows } = await pool.query(LIST_SQL + " WHERE l.doctor_id=$1 AND l.date >= $2 ORDER BY l.date, l.session", [req.params.doctorId, todayIST()]);
    const u = req.user;
    let full = u.role === "admin" || (u.role === "doctor" && u.doctorId === req.params.doctorId);
    const hid = u.hospitalId || u.hospital_id;
    if (!full && hid && (u.role === "hospital_admin" || u.frontOfficeStaffId)) {
      const d = (await pool.query("SELECT hospital_id FROM doctors WHERE id=$1", [req.params.doctorId])).rows[0];
      full = !!(d && d.hospital_id === hid);
    }
    res.json({ leaves: rows.map((r) => full ? rowOut(r) : { id: r.id, doctorId: r.doctor_id, date: r.date, session: r.session }) });
  } catch (e) { res.status(500).json({ error: "Could not load leaves" }); }
});

router.get("/hospital/:hospitalId", requireAuth, async (req, res) => {
  try {
    await ready;
    const role = req.user.role;
    const hid = req.params.hospitalId;
    const own = req.user.hospitalId || req.user.hospital_id;
    if (role !== "admin" && own !== hid) return res.status(403).json({ error: "Not allowed" });
    const { rows } = await pool.query(
      LIST_SQL.replace("FROM doctor_leaves l", "FROM doctor_leaves l JOIN doctors d ON d.id = l.doctor_id") + " WHERE d.hospital_id=$1 AND l.date >= $2 ORDER BY l.date, l.session",
      [hid, todayIST()]);
    res.json({ leaves: rows.map(rowOut) });
  } catch (e) { res.status(500).json({ error: "Could not load leaves" }); }
});

router.post("/", doctorSelf, async (req, res) => {
  const doctorId = req.user.doctorId;
  const date = String((req.body || {}).date || "");
  const session = String((req.body || {}).session || "");
  const reason = String((req.body || {}).reason || "").trim().slice(0, 120) || null;
  const confirm = (req.body || {}).confirm === true;
  const client = await pool.connect();
  try {
    await ready;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(dayMs(date))) throw fail(400, "Choose a valid date.");
    if (!SESSIONS.includes(session)) throw fail(400, "Choose a valid session.");
    const today = todayIST();
    if (date < today) throw fail(400, "You cannot mark leave for a past date.");
    if ((dayMs(date) - dayMs(today)) / 86400000 > MAX_DAYS_AHEAD) throw fail(400, "Leave can be marked up to " + MAX_DAYS_AHEAD + " days ahead.");

    const d = await client.query("SELECT id, name, sessions FROM doctors WHERE id=$1", [doctorId]);
    if (!d.rows[0]) throw fail(404, "Doctor not found.");
    if (!doctorSessions(d.rows[0].sessions).includes(session)) throw fail(400, "You do not have a " + session + " session.");

    const key = `${doctorId}_${date}_${session}`;
    const live = await client.query("SELECT id FROM bookings WHERE session_id=$1 AND status='confirmed'", [key]);
    if (live.rows.length && !confirm)
      throw fail(409, live.rows.length + " patient(s) have already booked this session. Marking leave will cancel their tokens and refund them.", { code: "HAS_BOOKINGS", count: live.rows.length });

    const id = "lv_" + crypto.randomBytes(6).toString("hex");
    await client.query("BEGIN");
    const ins = await client.query(
      "INSERT INTO doctor_leaves (id, doctor_id, date, session, reason) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (doctor_id, date, session) DO NOTHING RETURNING id",
      [id, doctorId, date, session, reason]);
    if (!ins.rows.length) { await client.query("ROLLBACK"); throw fail(409, "You already marked leave for this session."); }
    await setCancelledKey(client, key, true);
    const cancelled = await client.query(
      "UPDATE bookings SET status='cancelled', close_reason='Doctor on leave' WHERE session_id=$1 AND status='confirmed' RETURNING id, patient_id, for_user_id, doctor_name, payment_done",
      [key]);
    await client.query("COMMIT");
    bustCache();

    for (const b of cancelled.rows) {
      if (Number(b.payment_done) === 1) refundBooking(b.id).catch(() => {});
      sendPushToBooking(b, {
        title: "Doctor on leave",
        body: "Dr. " + d.rows[0].name + " is on leave for the " + session + " session on " + date.split("-").reverse().join("-") + ". Your token is cancelled" + (Number(b.payment_done) === 1 ? " and refunded." : ".") + " Please book another session.",
        data: { event: "doctor-leave", doctorId },
      }).catch(() => {});
    }
    try { broadcast({ type: "doctor_leave", doctorId, date, session, on: true }); } catch (_) {}
    res.json({ success: true, id, cancelledBookings: cancelled.rows.length });
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch (_) {}
    if (e.status) return res.status(e.status).json(Object.assign({ error: e.message }, e.extra || {}));
    console.error("[leaves POST]", e.message);
    res.status(500).json({ error: "Could not mark leave" });
  } finally { client.release(); }
});

router.delete("/:id", doctorSelf, async (req, res) => {
  const client = await pool.connect();
  try {
    await ready;
    await client.query("BEGIN");
    const r = await client.query("DELETE FROM doctor_leaves WHERE id=$1 AND doctor_id=$2 RETURNING doctor_id, date, session", [req.params.id, req.user.doctorId]);
    if (!r.rows[0]) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Leave not found" }); }
    const { doctor_id, date, session } = r.rows[0];
    await setCancelledKey(client, `${doctor_id}_${date}_${session}`, false);
    await client.query("COMMIT");
    bustCache();
    try { broadcast({ type: "doctor_leave", doctorId: doctor_id, date, session, on: false }); } catch (_) {}
    res.json({ success: true });
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch (_) {}
    console.error("[leaves DELETE]", e.message);
    res.status(500).json({ error: "Could not remove leave" });
  } finally { client.release(); }
});

module.exports = router;
