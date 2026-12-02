"use strict";
// Insurance Desk staff: separate hospital-side login (role "insurance_desk").
const express = require("express");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const { randomBytes } = require("crypto");
const { issueCode } = require("../services/loginCodes");
const { pool } = require("../db/init");
const { syncPassword } = require("../services/passwordSync");
const { requireAdminOrHospitalAdmin } = require("../middleware/auth");
const emp = require("../services/employees");
const router = express.Router();

const JWT_SECRET = require("../utils/secrets").JWT_SECRET;
const rid = (n = 10) => randomBytes(n).toString("hex").slice(0, n);
const sign = (p) => jwt.sign(p, JWT_SECRET, { expiresIn: "7d" });

pool.query(`
  CREATE TABLE IF NOT EXISTS insurance_desk_staff (
    id          TEXT PRIMARY KEY,
    hospital_id TEXT NOT NULL,
    code        TEXT NOT NULL UNIQUE,
    name        TEXT NOT NULL,
    phone       TEXT,
    password    TEXT NOT NULL,
    first_login INTEGER NOT NULL DEFAULT 1,
    is_active   INTEGER NOT NULL DEFAULT 1,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS idx_ins_desk_staff_hospital ON insurance_desk_staff(hospital_id);
`).catch((e) => console.warn("[insurance_desk_staff] migration:", e.message));

// ---- HR / Staff link: every insurance desk login is also an employee row (role "insurance_desk") ----
// That row is what HR / Staff, Attendance, salary and Permissions read.
const todayIST = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
async function linkHr(db, s, hid, joinDate) {
  const ex = await db.query("SELECT 1 FROM hospital_staff WHERE login_type='insurance_desk' AND login_id=$1", [s.id]);
  if (ex.rows.length) return;
  await db.query(
    "INSERT INTO hospital_staff (id, hospital_id, name, role, department, phone, shift, shifts, join_date, login_type, login_id, is_active) " +
    "VALUES ($1,$2,$3,'insurance_desk','Insurance Desk',$4,'morning',ARRAY['morning'],$5,'insurance_desk',$6,1) ON CONFLICT DO NOTHING",
    ["staff_" + rid(10), hid, s.name, s.phone || null, joinDate || todayIST(), s.id]);
}

// Existing logins that have no HR row yet get one (safe to run on every start; never touches removed or terminated staff).
(async function backfillHr() {
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      await require("../db/staffCentral").ready;
      const { rows } = await pool.query(
        "SELECT s.id, s.hospital_id, s.name, s.phone, to_char(s.created_at AT TIME ZONE 'Asia/Kolkata','YYYY-MM-DD') AS joined " +
        "FROM insurance_desk_staff s WHERE s.is_active=1 AND s.code NOT LIKE '%~%' " +
        "AND NOT EXISTS (SELECT 1 FROM hospital_staff h WHERE h.login_type='insurance_desk' AND h.login_id=s.id)");
      for (const s of rows) {
        try { await linkHr(pool, s, s.hospital_id, s.joined); }
        catch (e) { try { await linkHr(pool, { ...s, phone: null }, s.hospital_id, s.joined); } catch (e2) { console.warn("[insurance_desk_staff] HR link:", s.id, e2.message); } }
      }
      if (rows.length) console.log("[insurance_desk_staff] linked " + rows.length + " login(s) to HR/Staff");
      return;
    } catch (e) { await new Promise((r) => setTimeout(r, 5000)); }
  }
  console.warn("[insurance_desk_staff] HR backfill skipped (tables not ready)");
})();

function payloadOf(s) {
  return { id: "ins_" + s.code, code: s.code, name: s.name, insuranceDeskId: s.id, hospitalId: s.hospital_id, hospitalName: s.hospital_name, role: "insurance_desk" };
}
async function findStaff(code) {
  const { rows } = await pool.query(
    "SELECT s.*, h.name AS hospital_name FROM insurance_desk_staff s JOIN hospitals h ON h.id = s.hospital_id WHERE UPPER(s.code)=UPPER($1)",
    [String(code || "").trim()]);
  return rows[0];
}

// ---- login ----
router.post("/login", async (req, res) => {
  try {
    const { code, password } = req.body || {};
    if (!code || !password) return res.status(400).json({ error: "Code and password required" });
    const s = await findStaff(code);
    if (!s || s.is_active === 0) return res.status(401).json({ error: "Invalid access code. Please check with your admin." });
    if (!(await bcrypt.compare(String(password), s.password))) return res.status(401).json({ error: "Incorrect password." });
    if (s.first_login === 1) return res.json({ firstLogin: true });
    const p = payloadOf(s);
    res.json({ token: sign(p), user: p });
  } catch (err) { console.error("[ins-desk login]", err.message); res.status(500).json({ error: err.message }); }
});

router.post("/set-password", async (req, res) => {
  try {
    const { code, currentPassword, newPassword } = req.body || {};
    if (!code || !currentPassword || !newPassword) return res.status(400).json({ error: "code, currentPassword and newPassword are required" });
    if (String(newPassword).length < 6) return res.status(400).json({ error: "Password must be at least 6 characters" });
    if (String(newPassword) === String(currentPassword)) return res.status(400).json({ error: "New password must be different from the current one" });
    const s = await findStaff(code);
    if (!s || s.is_active === 0) return res.status(401).json({ error: "Invalid access code" });
    if (!(await bcrypt.compare(String(currentPassword), s.password))) return res.status(401).json({ error: "Current password is incorrect" });
    const hash = await bcrypt.hash(String(newPassword), 10);
    await pool.query("UPDATE insurance_desk_staff SET password=$1, first_login=0 WHERE id=$2", [hash, s.id]);
    await syncPassword({ type: "insurance_desk", id: s.id, hospitalId: s.hospital_id, plain: String(newPassword), action: "first-login", actorId: s.id });
    const p = payloadOf(s);
    res.json({ token: sign(p), user: p });
  } catch (err) { console.error("[ins-desk set-password]", err.message); res.status(500).json({ error: err.message }); }
});

// ---- hospital admin: manage insurance desk staff ----
const hospitalIdOf = (req) => (req.user.role === "admin" ? (req.query.hospitalId || (req.body && req.body.hospitalId)) : req.user.hospitalId);

router.get("/staff", requireAdminOrHospitalAdmin, async (req, res) => {
  try {
    const hid = hospitalIdOf(req);
    if (!hid) return res.status(400).json({ error: "hospitalId required" });
    const { rows } = await pool.query(
      "SELECT id, name, phone, code, created_at FROM insurance_desk_staff WHERE hospital_id=$1 AND is_active=1 ORDER BY created_at DESC", [hid]);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post("/staff", requireAdminOrHospitalAdmin, async (req, res) => {
  const client = await pool.connect();
  try {
    const hid = hospitalIdOf(req);
    const { name, phone, password } = req.body || {};
    if (phone && !/^[0-9+\-\s]{7,15}$/.test(String(phone).trim())) return res.status(400).json({ error: "Enter a valid contact number" });
    if (!hid || !name || !String(name).trim()) return res.status(400).json({ error: "Name required" });
    if (!password || String(password).length < 6) return res.status(400).json({ error: "Password must be at least 6 characters" });
    const dup = await emp.duplicateMessage(hid, { phone: phone ? String(phone).trim() : null });
    if (dup) return res.status(409).json({ error: dup });
    const hash = await bcrypt.hash(String(password), 10);
    for (let i = 0; i < 5; i++) {
      const code = await issueCode(hid, "insurance_desk");
      try {
        await client.query("BEGIN");
        const { rows } = await client.query(
          "INSERT INTO insurance_desk_staff (id, hospital_id, code, name, phone, password) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, name, phone, code, created_at",
          ["ids_" + rid(12), hid, code, String(name).trim(), phone || null, hash]);
        await linkHr(client, rows[0], hid);
        await client.query("COMMIT");
        await syncPassword({ type: "insurance_desk", id: rows[0].id, hospitalId: hid, plain: String(password), action: "create", actorId: req.user && req.user.id });
        return res.status(201).json(rows[0]);
      } catch (e) {
        try { await client.query("ROLLBACK"); } catch (_) {}
        if (e.code === "23505") continue;
        throw e;
      }
    }
    res.status(409).json({ error: "Please try again" });
  } catch (err) { res.status(err.code === "P0001" ? 409 : 500).json({ error: err.message }); }
  finally { client.release(); }
});

router.delete("/staff/:id", requireAdminOrHospitalAdmin, async (req, res) => {
  try {
    const hid = hospitalIdOf(req);
    const { rows } = await pool.query(
      "UPDATE insurance_desk_staff SET is_active=0, code=CASE WHEN code LIKE '%~%' THEN code ELSE code || '~' || (SELECT count(*)+1 FROM insurance_desk_staff x WHERE x.code LIKE insurance_desk_staff.code || '~%') END WHERE id=$1 AND hospital_id=$2 RETURNING id",
      [req.params.id, hid]);
    if (!rows.length) return res.status(404).json({ error: "Staff not found" });
    await pool.query("UPDATE hospital_staff SET is_active=0, removed_at=now() WHERE login_type='insurance_desk' AND login_id=$1", [req.params.id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.patch("/staff/:id/password", requireAdminOrHospitalAdmin, async (req, res) => {
  try {
    const hid = hospitalIdOf(req);
    const { password } = req.body || {};
    if (!password || String(password).length < 6) return res.status(400).json({ error: "Password must be at least 6 characters" });
    const hash = await bcrypt.hash(String(password), 10);
    const { rows } = await pool.query(
      "UPDATE insurance_desk_staff SET password=$1, first_login=1 WHERE id=$2 AND hospital_id=$3 RETURNING id", [hash, req.params.id, hid]);
    if (!rows.length) return res.status(404).json({ error: "Staff not found" });
    await syncPassword({ type: "insurance_desk", id: req.params.id, hospitalId: hid, plain: String(password), action: "change", actorId: req.user && req.user.id });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
