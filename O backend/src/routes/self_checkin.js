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
  const s = (await pool.query("SELECT latitude, longitude FROM self_checkin_sites WHERE hospital_id=$1", [req.user.hospitalId])).rows[0];
  res.json({ hospitalId: req.user.hospitalId, saved: !!s });
}));
router.put("/site", only("hospital_admin"), wrap(async (req, res) => {
  const lat = Number(req.body.lat), lng = Number(req.body.lng);
  if (!okCoords(lat, lng)) return res.status(400).json({ error: "Invalid location" });
  await pool.query("INSERT INTO self_checkin_sites (hospital_id, latitude, longitude) VALUES ($1,$2,$3) ON CONFLICT (hospital_id) DO UPDATE SET latitude=$2, longitude=$3, updated_at=now()", [req.user.hospitalId, lat, lng]);
  res.json({ ok: true });
}));

router.get("/:hid", only("patient"), wrap(async (req, res) => {
  const h = (await pool.query("SELECT name FROM hospitals WHERE id=$1", [req.params.hid])).rows[0];
  if (!h) return res.status(404).json({ error: "Hospital not found" });
  const { rows } = await pool.query("SELECT b.id, b.patient_name, b.doctor_name, b.session, b.token_number, b.checked_in_at FROM bookings b JOIN doctors d ON d.id=b.doctor_id WHERE " + MINE + " ORDER BY b.token_number", [req.user.id, req.params.hid, todayIST()]);
  res.set("Cache-Control", "no-store");
  res.json({ hospital: h.name, bookings: rows });
}));

router.post("/:hid", only("patient"), wrap(async (req, res) => {
  const s = (await pool.query("SELECT latitude, longitude FROM self_checkin_sites WHERE hospital_id=$1", [req.params.hid])).rows[0];
  if (!s) return res.status(409).json({ error: "Self check-in is not set up here. Please go to the front office." });
  const lat = Number(req.body.lat), lng = Number(req.body.lng), acc = Math.min(Math.max(Number(req.body.accuracy) || 0, 0), 100);
  if (!okCoords(lat, lng) || metres(lat, lng, s.latitude, s.longitude) - acc > 200)
    return res.status(403).json({ error: "You do not seem to be at the hospital. Please go to the front office." });
  const r = await pool.query("UPDATE bookings b SET checked_in_at=COALESCE(b.checked_in_at, now()), checked_in_by=COALESCE(b.checked_in_by,'self') FROM doctors d WHERE d.id=b.doctor_id AND " + MINE + " AND b.id=$4", [req.user.id, req.params.hid, todayIST(), String(req.body.bookingId || "")]);
  if (!r.rowCount) return res.status(404).json({ error: "No booking today" });
  res.json({ ok: true });
}));

module.exports = router;
