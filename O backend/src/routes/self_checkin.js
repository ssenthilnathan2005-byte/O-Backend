"use strict";
// QR self check-in. Sets the same checked_in_at field that the front office sets.
const express = require("express");
const { pool } = require("../db/init");
const { requireAuth } = require("../middleware/auth");

const { getSessionTiming } = require("../utils/scheduleCapacity");

const router = express.Router();
const DEFAULTS = { morning: { start: "09:00", end: "12:00" }, afternoon: { start: "14:00", end: "17:00" }, evening: { start: "18:00", end: "21:00" } };
const OPEN_BEFORE_MIN = 120; // self check-in opens 2 hours before the session starts
function opening(b) {
  let t = null;
  try { t = JSON.parse(b.session_timings); } catch (_) {}
  const timing = getSessionTiming(b, todayIST(), b.session, t, DEFAULTS[b.session]);
  const [h, m] = String(timing ? timing.start : "00:00").split(":").map(Number);
  const at = Math.max(h * 60 + (m || 0) - OPEN_BEFORE_MIN, 0);
  const now = new Date(Date.now() + 5.5 * 3600 * 1000);
  const hh = Math.floor(at / 60), mm = String(at % 60).padStart(2, "0");
  return { open: now.getUTCHours() * 60 + now.getUTCMinutes() >= at, opens_at: ((hh % 12) || 12) + ":" + mm + (hh < 12 ? " AM" : " PM") };
}
const todayIST = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);

const only = role => (req, res, next) => requireAuth(req, res, () =>
  req.user.role === role ? next() : res.status(403).json({ error: "Not allowed for this login" }));
const wrap = fn => async (req, res) => {
  try { await fn(req, res); }
  catch (e) { console.error("[self-checkin]", e.message); res.status(500).json({ error: "Something went wrong. Please go to the front office." }); }
};
const MINE = "(b.patient_id=$1 OR to_jsonb(b)->>'for_user_id'=$1) AND d.hospital_id=$2 AND b.date=$3 AND b.status='confirmed' AND b.archived=FALSE";

// Hospital admin: hospital id for the printable QR.
router.get("/site", only("hospital_admin"), (req, res) => res.json({ hospitalId: req.user.hospitalId }));

router.get("/:hid", only("patient"), wrap(async (req, res) => {
  const h = (await pool.query("SELECT name FROM hospitals WHERE id=$1", [req.params.hid])).rows[0];
  if (!h) return res.status(404).json({ error: "Hospital not found" });
  const { rows } = await pool.query("SELECT b.id, b.patient_name, b.doctor_name, b.session, b.token_number, b.checked_in_at, d.schedule_config, d.session_timings FROM bookings b JOIN doctors d ON d.id=b.doctor_id WHERE " + MINE + " ORDER BY b.token_number", [req.user.id, req.params.hid, todayIST()]);
  res.set("Cache-Control", "no-store");
  res.json({ hospital: h.name, bookings: rows.map(({ schedule_config, session_timings, ...b }) => ({ ...b, ...opening({ ...b, schedule_config, session_timings }) })) });
}));

router.post("/:hid", only("patient"), wrap(async (req, res) => {
  const id = String((req.body || {}).bookingId || "");
  const cur = (await pool.query("SELECT b.session, d.schedule_config, d.session_timings FROM bookings b JOIN doctors d ON d.id=b.doctor_id WHERE " + MINE + " AND b.id=$4", [req.user.id, req.params.hid, todayIST(), id])).rows[0];
  if (!cur) return res.status(404).json({ error: "No booking today" });
  const o = opening(cur);
  if (!o.open) return res.status(403).json({ error: "Self check-in opens at " + o.opens_at });
  const r = await pool.query("UPDATE bookings b SET checked_in_at=COALESCE(b.checked_in_at, now()), checked_in_by=COALESCE(b.checked_in_by,'self') FROM doctors d WHERE d.id=b.doctor_id AND " + MINE + " AND b.id=$4", [req.user.id, req.params.hid, todayIST(), id]);
  if (!r.rowCount) return res.status(404).json({ error: "No booking today" });
  res.json({ ok: true });
}));

module.exports = router;