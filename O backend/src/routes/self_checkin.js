"use strict";
// QR self check-in. Sets the same checked_in_at field that the front office sets.
const express = require("express");
const { pool } = require("../db/init");
const { requireAuth } = require("../middleware/auth");

const router = express.Router();
const todayIST = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
const ready = pool.query("CREATE TABLE IF NOT EXISTS self_checkin_sites (hospital_id TEXT PRIMARY KEY, latitude REAL NOT NULL, longitude REAL NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())")
  .catch(e => console.warn("[self-checkin] setup:", e.message));

const only = role => (req, res, next) => requireAuth(req, res, () =>
  req.user.role === role ? next() : res.status(403).json({ error: "Not allowed for this login" }));
const wrap = fn => async (req, res) => {
  try { await ready; await fn(req, res); }
  catch (e) { console.error("[self-checkin]", e.message); res.status(500).json({ error: "Something went wrong. Please go to the front office." }); }
};
const okCoords = (a, o) => Number.isFinite(a) && Number.isFinite(o) && Math.abs(a) <= 90 && Math.abs(o) <= 180;
function metres(a1, o1, a2, o2) {
  const r = Math.PI / 180;
  const h = Math.sin((a2 - a1) * r / 2) ** 2 + Math.cos(a1 * r) * Math.cos(a2 * r) * Math.sin((o2 - o1) * r / 2) ** 2;
  return 12742000 * Math.asin(Math.sqrt(h));
}
const MINE = "(b.patient_id=$1 OR b.for_user_id=$1) AND d.hospital_id=$2 AND b.date=$3 AND b.status='confirmed' AND b.archived=FALSE";

router.get("/site", only("hospital_admin"), wrap(async (req, res) => {
  const r = await pool.query("UPDATE bookings b SET checked_in_at=COALESCE(b.checked_in_at, now()), checked_in_by=COALESCE(b.checked_in_by,'self') FROM doctors d WHERE d.id=b.doctor_id AND " + MINE + " AND b.id=$4", [req.user.id, req.params.hid, todayIST(), String(req.body.bookingId || "")]);
  if (!r.rowCount) return res.status(404).json({ error: "No booking today" });
  res.json({ ok: true });
}));

module.exports = router;
