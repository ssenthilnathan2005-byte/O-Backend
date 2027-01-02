"use strict";
const jwt = require("jsonwebtoken");

const { JWT_SECRET } = require("../utils/secrets");

function unavailable(res) {
  if (!res.headersSent) res.status(503).json({ error: "Could not verify your session. Please try again." });
}
const _docActive = new Map();
const _staffActive = new Map();
const _STAFF_TABLES = { nurseId: "nurses", frontOfficeStaffId: "front_office_staff", pharmacyStaffId: "pharmacy_staff", labStaffId: "hospital_lab_staff", insuranceDeskId: "insurance_desk_staff" };
function staffActiveCheck(req, res, next) {
  const u = req.user;
  if (!u) return next();
  const field = Object.keys(_STAFF_TABLES).find((f) => u[f]);
  if (!field) return next();
  const table = _STAFF_TABLES[field];
  const deny = () => res.status(401).json({ error: "Session ended. Please log in again." });
  const key = table + ":" + u[field];
  const hit = _staffActive.get(key);
  if (hit && Date.now() - hit.t < 15000) return hit.ok ? next() : deny();
  const { pool } = require("../db/init");
  pool.query("SELECT is_active FROM " + table + " WHERE id=$1", [u[field]]).then(
    (r) => {
      const ok = !!r.rows[0] && r.rows[0].is_active !== 0;
      _staffActive.set(key, { ok, t: Date.now() });
      return ok ? next() : deny();
    },
    (e) => { console.warn("[auth] staff active check:", e.message); unavailable(res); }
  );
}

function doctorActiveCheck(req, res, next) {
  const u = req.user;
  if (!u || u.role !== "doctor" || !u.doctorId) return next();
  const deny = () => res.status(401).json({ error: "Session ended. Please log in again." });
  const hit = _docActive.get(u.doctorId);
  if (hit && Date.now() - hit.t < 15000) return hit.ok ? next() : deny();
  const { pool } = require("../db/init");
  pool.query("SELECT is_active FROM doctors WHERE id=$1", [u.doctorId]).then(
    (r) => {
      const ok = !!r.rows[0] && r.rows[0].is_active !== 0;
      _docActive.set(u.doctorId, { ok, t: Date.now() });
      return ok ? next() : deny();
    },
    (e) => { console.warn("[auth] doctor active check:", e.message); unavailable(res); }
  );
}

// Basic plan hospitals have no Hospital Admin login: block any admin token already issued.
const _haPlan = new Map();
function hospitalAdminPlanCheck(req, res, next) {
  const u = req.user;
  if (!u || u.role !== "hospital_admin" || !u.hospitalId) return next();
  const deny = () => res.status(401).json({ error: "Hospital Admin login is not included in the Basic plan. Please upgrade to Premium.", code: "PLAN_UPGRADE_REQUIRED" });
  const hit = _haPlan.get(u.hospitalId);
  if (hit && Date.now() - hit.t < 15000) return hit.basic ? deny() : next();
  const { pool } = require("../db/init");
  pool.query("SELECT plan FROM hospitals WHERE id=$1", [u.hospitalId]).then(
    (r) => {
      const basic = !r.rows[0] || r.rows[0].plan === "basic";
      _haPlan.set(u.hospitalId, { basic, t: Date.now() });
      return basic ? deny() : next();
    },
    (e) => { console.warn("[auth] plan check:", e.message); unavailable(res); }
  );
}

// A token issued before the account's last password change is no longer valid.
const _pwAt = new Map();
async function issuedBeforePasswordChange(table, id, iat) {
  const { pool } = require("../db/init");
  try {
    const r = await pool.query("SELECT floor(extract(epoch FROM password_changed_at)) AS at FROM " + table + " WHERE id=$1", [id]);
    return !!(r.rows[0] && r.rows[0].at !== null && Number(iat || 0) < Number(r.rows[0].at));
  } catch (e) {
    if (e.code === "42703" || e.code === "42P01") return false; // tracking column not created yet
    throw e;
  }
}
function passwordChangeCheck(req, res, next) {
  const u = req.user;
  const field = Object.keys(_STAFF_TABLES).find((f) => u[f]);
  let table, id;
  if (field) { table = _STAFF_TABLES[field]; id = u[field]; }
  else if (u.role === "doctor") { table = "doctors"; id = u.doctorId; }
  else if (["patient", "hospital_admin", "lab_admin"].includes(u.role)) { table = "users"; id = u.id; }
  if (!id) return next();
  const done = (old) => old ? res.status(401).json({ error: "Your password was changed. Please log in again." }) : next();
  const key = table + ":" + id + ":" + u.iat;
  const hit = _pwAt.get(key);
  if (hit && Date.now() - hit.t < 15000) return done(hit.old);
  issuedBeforePasswordChange(table, id, u.iat).then(
    (old) => { if (_pwAt.size > 5000) _pwAt.clear(); _pwAt.set(key, { old, t: Date.now() }); done(old); },
    (e) => { console.warn("[auth] password change check:", e.message); res.status(503).json({ error: "Could not verify your session. Please try again." }); }
  );
}

function requireAuth(req, res, next) {
  const header = req.headers.authorization || "";
  const token  = header.startsWith("Bearer ") ? header.slice(7).trim() : null;
  if (!token) return res.status(401).json({ error: "No token provided" });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    // Single-purpose tokens (e.g. password-reset links) must never work as login sessions.
    if (decoded && decoded.purpose) return res.status(401).json({ error: "Invalid token. Please log in again." });
    // Blacklist check
    const crypto = require("crypto");
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const { pool } = require("../db/init");
    pool.query("SELECT 1 FROM token_blacklist WHERE token_hash=$1 AND expires_at > now()", [tokenHash]).then(r => {
      if (r.rows.length) return res.status(401).json({ error: "Session ended. Please log in again." });
      req.user = decoded;
      req.tokenHash = tokenHash;
      doctorActiveCheck(req, res, () => staffActiveCheck(req, res, () => hospitalAdminPlanCheck(req, res, () => passwordChangeCheck(req, res, next))));
    }).catch((e) => {
      console.warn("[auth] blacklist check failed:", e.message);
      return unavailable(res);
    });
    return;
  } catch (err) {
    if (err.name === "TokenExpiredError")
      return res.status(401).json({ error: "Session expired. Please log in again." });
    return res.status(401).json({ error: "Invalid token. Please log in again." });
  }
}

function requireAdmin(req, res, next) {
  requireAuth(req, res, () => {
    if (req.user.role !== "admin")
      return res.status(403).json({ error: "Admin access required" });
    next();
  });
}

function requireDoctor(req, res, next) {
  requireAuth(req, res, () => {
    if (req.user.role !== "doctor")
      return res.status(403).json({ error: "Doctor access required" });
    next();
  });
}

function requireDoctorOrAdmin(req, res, next) {
  requireAuth(req, res, () => {
    if (req.user.role !== "doctor" && req.user.role !== "admin")
      return res.status(403).json({ error: "Doctor or admin access required" });
    next();
  });
}

function requirePharmacy(req, res, next) {
  requireAuth(req, res, () => {
    if (req.user.role !== "pharmacy")
      return res.status(403).json({ error: "Pharmacy staff access required" });
    next();
  });
}

function requirePharmacyOrAdmin(req, res, next) {
  requireAuth(req, res, () => {
    if (req.user.role !== "pharmacy" && req.user.role !== "admin")
      return res.status(403).json({ error: "Pharmacy or admin access required" });
    next();
  });
}


function requireAdminOrHospitalAdmin(req, res, next) {
  requireAuth(req, res, () => {
    if (req.user.role === "admin" || req.user.role === "hospital_admin") return next();
    return res.status(403).json({ error: "Admin or Hospital Admin access required" });
  });
}
function requireCto(req, res, next) {
  requireAuth(req, res, () => {
    if (req.user.role !== "cto")
      return res.status(403).json({ error: "CTO access required" });
    next();
  });
}
module.exports = {
  requireCto,
  requireAuth, requireAdmin, requireDoctor, requireDoctorOrAdmin, requireAdminOrHospitalAdmin,
  requirePharmacy, requirePharmacyOrAdmin,
};
module.exports.issuedBeforePasswordChange = issuedBeforePasswordChange;
