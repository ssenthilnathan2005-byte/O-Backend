"use strict";
const express = require("express");
const { pool } = require("../db/init");
const { requireAuth } = require("../middleware/auth");
const router = express.Router();

const ROLES = ["doctor", "front_office", "pharmacy", "nurse", "hospital_lab", "insurance_desk"];
const MODULES = [
  "revenue", "billing", "all_patients", "live_patients", "beds_wards", "vitals",
  "ipd", "lab", "pharmacy", "inventory", "hr", "attendance",
  "ipd_bed_requests", "ipd_collections", "ipd_patient_ops", "ipd_patient_billing",
  "insurance",
];
// Sub-permissions of ipd. An ipd saved before they existed (no sub key at all) means all three.
const IPD_SUBS = ["ipd_bed_requests", "ipd_collections", "ipd_patient_ops", "ipd_patient_billing"];
// The single "ipd_patients" key became two: patient operations and billing.
function upgradeLegacy(mods) {
  const m = Array.isArray(mods) ? [...mods] : [];
  if (!m.includes("ipd_patients")) return m;
  const rest = m.filter(x => x !== "ipd_patients");
  for (const k of ["ipd_patient_ops", "ipd_patient_billing"]) if (!rest.includes(k)) rest.push(k);
  return rest;
}
function normalizeMods(mods) {
  const m = upgradeLegacy(mods);
  const hasIpd = m.includes("ipd");
  if (hasIpd && !IPD_SUBS.some(s => m.includes(s))) return [...m, ...IPD_SUBS];
  if (!hasIpd) return m.filter(x => !IPD_SUBS.includes(x));
  return m;
}
const DEFAULTS = {
  doctor:       ["live_patients", "lab"],
  front_office: ["live_patients", "ipd", "beds_wards"],
  pharmacy:     ["pharmacy", "inventory"],
  nurse:        ["beds_wards", "vitals"],
  hospital_lab: ["lab"],
  insurance_desk: ["insurance", "live_patients", "ipd"],
};

pool.query(`
  CREATE TABLE IF NOT EXISTS hospital_role_permissions (
    hospital_id TEXT NOT NULL,
    role        TEXT NOT NULL,
    modules     JSONB NOT NULL DEFAULT '[]',
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (hospital_id, role)
  )
`).catch(e => console.warn("[permissions] migration:", e.message));

async function hospitalOf(user) {
  if (user.hospitalId) return user.hospitalId;
  if (user.role === "doctor" && user.doctorId) {
    const { rows } = await pool.query("SELECT hospital_id FROM doctors WHERE id=$1", [user.doctorId]);
    return rows[0] ? rows[0].hospital_id : null;
  }
  return null;
}

const _permCache = new Map();
async function loadRole(hospitalId, role) {
  const key = hospitalId + ":" + role;
  const hit = _permCache.get(key);
  if (hit && Date.now() - hit.t < 15000) return hit.mods;
  const { rows } = await pool.query(
    "SELECT modules FROM hospital_role_permissions WHERE hospital_id=$1 AND role=$2",
    [hospitalId, role]);
  const mods = normalizeMods(rows[0] ? rows[0].modules : (DEFAULTS[role] || []));
  _permCache.set(key, { mods, t: Date.now() });
  return mods;
}

router.get("/", requireAuth, async (req, res) => {
  try {
    if (req.user.role !== "hospital_admin" && req.user.role !== "admin")
      return res.status(403).json({ error: "Forbidden" });
    const hospitalId = req.user.role === "admin" ? req.query.hospitalId : req.user.hospitalId;
    if (!hospitalId) return res.status(400).json({ error: "hospitalId required" });
    const out = {};
    for (const r of ROLES) out[r] = await loadRole(hospitalId, r);
    res.json({ roles: ROLES, modules: MODULES, permissions: out });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put("/:role", requireAuth, async (req, res) => {
  try {
    if (req.user.role !== "hospital_admin" && req.user.role !== "admin")
      return res.status(403).json({ error: "Forbidden" });
    const role = req.params.role;
    if (!ROLES.includes(role)) return res.status(400).json({ error: "Unknown role" });
    const hospitalId = req.user.role === "admin" ? req.body.hospitalId : req.user.hospitalId;
    if (!hospitalId) return res.status(400).json({ error: "hospitalId required" });
    let mods = upgradeLegacy(Array.isArray(req.body.modules) ? req.body.modules : []).filter(m => MODULES.includes(m));
    if (!mods.includes("ipd")) mods = mods.filter(m => !IPD_SUBS.includes(m));
    await pool.query(
      `INSERT INTO hospital_role_permissions (hospital_id, role, modules, updated_at)
       VALUES ($1,$2,$3,now())
       ON CONFLICT (hospital_id, role) DO UPDATE SET modules=$3, updated_at=now()`,
      [hospitalId, role, JSON.stringify(mods)]);
    _permCache.delete(hospitalId + ":" + role);
    res.json({ role, modules: normalizeMods(mods) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get("/me", requireAuth, async (req, res) => {
  try {
    const role = req.user.role;
    if (role === "hospital_admin" || role === "admin")
      return res.json({ role, modules: MODULES });
    if (!ROLES.includes(role)) return res.json({ role, modules: [] });
    const hospitalId = await hospitalOf(req.user);
    if (!hospitalId) return res.json({ role, modules: DEFAULTS[role] || [] });
    res.json({ role, modules: await loadRole(hospitalId, role) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

function requireAnyPerm(...keys) {
  return async (req, res, next) => {
    try {
      const role = req.user && req.user.role;
      if (role === "hospital_admin" || role === "admin") return next();
      if (!ROLES.includes(role)) return res.status(403).json({ error: "Forbidden" });
      const hospitalId = await hospitalOf(req.user);
      if (!hospitalId) return res.status(403).json({ error: "Forbidden" });
      if (!req.user.hospitalId) req.user.hospitalId = hospitalId;
      const mods = await loadRole(hospitalId, role);
      if (keys.some(k => mods.includes(k))) return next();
      return res.status(403).json({ error: "Not allowed by your hospital admin" });
    } catch (e) { return res.status(500).json({ error: e.message }); }
  };
}
function requirePerm(key) { return requireAnyPerm(key); }

async function hasAnyPerm(req, keys) {
  try {
    const role = req.user && req.user.role;
    if (role === "hospital_admin" || role === "admin") return true;
    if (!ROLES.includes(role)) return false;
    const hospitalId = await hospitalOf(req.user);
    if (!hospitalId) return false;
    if (!req.user.hospitalId) req.user.hospitalId = hospitalId;
    const mods = await loadRole(hospitalId, role);
    return keys.some(k => mods.includes(k));
  } catch (e) { return false; }
}

module.exports = router;
module.exports.requirePerm = requirePerm;
module.exports.requireAnyPerm = requireAnyPerm;
module.exports.hasAnyPerm = hasAnyPerm;
