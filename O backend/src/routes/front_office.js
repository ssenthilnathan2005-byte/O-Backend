"use strict";
const { assertSessionNotOnLeave } = require("../services/sessionLeave");
const express = require("express");
const { getSessionCapacity } = require("../utils/scheduleCapacity");
const { broadcast } = require("../services/ws");
const jwt = require("jsonwebtoken");
const { randomBytes, randomInt } = require("crypto");
const { pool } = require("../db/init");
const { syncPassword } = require("../services/passwordSync");
const { requireAuth } = require("../middleware/auth");
const { issueCode } = require("../services/loginCodes");
let bcrypt; try { bcrypt = require("bcryptjs"); } catch (_) { bcrypt = require("bcrypt"); }

const router = express.Router();
const JWT_SECRET = require("../utils/secrets").JWT_SECRET;
const sign = p => jwt.sign(p, JWT_SECRET, { expiresIn: "12h" });
const id = pre => pre + randomBytes(5).toString("hex");
const todayIST = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);

const ready = (async () => {
  await pool.query("CREATE TABLE IF NOT EXISTS front_office_staff (id TEXT PRIMARY KEY, hospital_id TEXT NOT NULL REFERENCES hospitals(id) ON DELETE CASCADE, code TEXT UNIQUE NOT NULL, name TEXT NOT NULL, phone TEXT NOT NULL, password TEXT, first_login INTEGER NOT NULL DEFAULT 0, is_active INTEGER NOT NULL DEFAULT 1, created_at TIMESTAMPTZ NOT NULL DEFAULT now())");
  await pool.query("ALTER TABLE bookings ADD COLUMN IF NOT EXISTS checked_in_at TIMESTAMPTZ");
  await pool.query("ALTER TABLE bookings ADD COLUMN IF NOT EXISTS no_show_at TIMESTAMPTZ");
  await pool.query("ALTER TABLE bookings ADD COLUMN IF NOT EXISTS checked_in_by TEXT");
  await pool.query("UPDATE bookings SET checked_in_at=now() WHERE booking_source='front_desk' AND status='confirmed' AND checked_in_at IS NULL");
  await pool.query("ALTER TABLE bookings ADD COLUMN IF NOT EXISTS vitals JSONB");
  await pool.query("ALTER TABLE bookings ADD COLUMN IF NOT EXISTS vitals_at TIMESTAMPTZ");
  await pool.query("ALTER TABLE bookings ADD COLUMN IF NOT EXISTS vitals_by TEXT");
  await pool.query("ALTER TABLE bookings ADD COLUMN IF NOT EXISTS fee_amount REAL");
  await pool.query("ALTER TABLE bookings ADD COLUMN IF NOT EXISTS fee_mode TEXT");
  await pool.query("ALTER TABLE bookings ADD COLUMN IF NOT EXISTS fee_paid_at TIMESTAMPTZ");
  await pool.query("ALTER TABLE bookings ADD COLUMN IF NOT EXISTS fee_by TEXT");
  await pool.query("ALTER TABLE bookings ADD COLUMN IF NOT EXISTS booking_source TEXT NOT NULL DEFAULT 'online'");
  await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS walkin_hospital_id TEXT");
})().catch(e => console.warn("[front-office] setup:", e.message));

function fo(req, res, next) {
  requireAuth(req, res, () => {
    if (req.user.role !== "front_office" && req.user.role !== "hospital_admin")
      return res.status(403).json({ error: "Front office access required" });
    if (!req.user.hospitalId) return res.status(403).json({ error: "No hospital on this account" });
    next();
  });
}
// FO_PERMS_V1: front office routes that follow Admin > Permissions
const { requireAnyPerm: _foAnyPerm } = require("./permissions");
function foPerm(...keys) {
  const gate = _foAnyPerm(...keys);
  return (req, res, next) => fo(req, res, () => gate(req, res, next));
}
function haOnly(req, res, next) {
  requireAuth(req, res, () => {
    if (req.user.role !== "hospital_admin" || !req.user.hospitalId)
      return res.status(403).json({ error: "Hospital admin access required" });
    next();
  });
}

// ---- login ----
const tries = new Map();
const throttled = k => { const n = Date.now(); const a = (tries.get(k) || []).filter(t => n - t < 600000); tries.set(k, a); return a.length >= 10; };
const failed = k => { const a = tries.get(k) || []; a.push(Date.now()); tries.set(k, a); };
async function checkPw(s, pw) {
  if (s.password) return bcrypt.compare(String(pw), s.password);
  return String(pw).trim() === String(s.phone || "").trim();
}
const payload = s => ({ id: "fo_" + s.code, code: s.code, frontOfficeStaffId: s.id, hospitalId: s.hospital_id, hospitalName: s.hospital_name, role: "front_office" });
const staffByCode = code => pool.query("SELECT s.*, h.name AS hospital_name FROM front_office_staff s JOIN hospitals h ON h.id=s.hospital_id WHERE UPPER(s.code)=UPPER($1)", [code]);

router.post("/login", async (req, res) => {
  try {
    await ready;
    const code = String((req.body || {}).code || "").trim(), password = String((req.body || {}).password || "");
    if (!code || !password) return res.status(400).json({ error: "Enter your code and password" });
    const key = code.toUpperCase() + "|" + req.ip;
    if (throttled(key)) return res.status(429).json({ error: "Too many attempts. Try again in a few minutes." });
    const s = (await staffByCode(code)).rows[0];
    if (!s || s.is_active === 0) { failed(key); return res.status(401).json({ error: "Invalid access code. Please check with your admin." }); }
    if (!(await checkPw(s, password))) { failed(key); return res.status(401).json({ error: "Incorrect password." }); }
    const p = payload(s);
    res.json({ token: sign(p), user: p });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post("/set-password", async (req, res) => {
  try {
    await ready;
    const { code, currentPassword, newPassword } = req.body || {};
    if (!code || !currentPassword || !newPassword) return res.status(400).json({ error: "code, currentPassword and newPassword are required" });
    if (String(newPassword).length < 6) return res.status(400).json({ error: "Password must be at least 6 characters" });
    if (String(newPassword) === String(currentPassword)) return res.status(400).json({ error: "New password must be different from the current one" });
    const s = (await staffByCode(String(code).trim())).rows[0];
    if (!s || s.is_active === 0) return res.status(401).json({ error: "Invalid access code" });
    if (!(await checkPw(s, currentPassword))) return res.status(401).json({ error: "Current password is incorrect" });
    await pool.query("UPDATE front_office_staff SET password=$1, first_login=0 WHERE id=$2", [await bcrypt.hash(String(newPassword), 10), s.id]);
    await syncPassword({ type: "front_office", id: s.id, hospitalId: s.hospital_id, plain: String(newPassword), action: "first-login", actorId: s.id });
    const p = payload(s);
    res.json({ token: sign(p), user: p });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---- staff management (hospital admin) ----
router.get("/staff", haOnly, async (req, res) => {
  try {
    await ready;
    const { rows } = await pool.query("SELECT id, code, name, phone, is_active, first_login, created_at FROM front_office_staff WHERE hospital_id=$1 AND code NOT LIKE '%~%' ORDER BY created_at DESC", [req.user.hospitalId]);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post("/staff", haOnly, async (req, res) => {
  try {
    await ready;
    const name = String((req.body || {}).name || "").trim(), phone = String((req.body || {}).phone || "").trim();
    if (!name || !phone) return res.status(400).json({ error: "Name and phone are required" });
    if (!/^[6-9]\d{9}$/.test(phone) || /^(\d)\1{9}$/.test(phone)) return res.status(400).json({ error: "Enter a valid 10-digit mobile number" });
    const password = String((req.body || {}).password || "");
    if (password.length < 6) return res.status(400).json({ error: "Password must be at least 6 characters" });
    const pwHash = await bcrypt.hash(password, 10);
    for (let i = 0; i < 6; i++) {
      const code = await issueCode(req.user.hospitalId, "front_office");
      try {
        const { rows } = await pool.query("INSERT INTO front_office_staff (id, hospital_id, code, name, phone, password, first_login) VALUES ($1,$2,$3,$4,$5,$6,0) RETURNING id, code, name, phone, is_active, created_at", [id("fos_"), req.user.hospitalId, code, name, phone, pwHash]);
        await syncPassword({ type: "front_office", id: rows[0].id, hospitalId: req.user.hospitalId, plain: password, action: "create", actorId: req.user.id });
        return res.status(201).json(rows[0]);
      } catch (e) { if (e.code !== "23505") throw e; }
    }
    res.status(500).json({ error: "Could not generate a unique code, try again" });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.patch("/staff/:sid", haOnly, async (req, res) => {
  try {
    await ready;
    const b = req.body || {};
    if (typeof b.password === "string") {
      if (b.password.length < 6) return res.status(400).json({ error: "Password must be at least 6 characters" });
      await pool.query("UPDATE front_office_staff SET password=$1, first_login=0 WHERE id=$2 AND hospital_id=$3", [await bcrypt.hash(b.password, 10), req.params.sid, req.user.hospitalId]);
      await syncPassword({ type: "front_office", id: req.params.sid, hospitalId: req.user.hospitalId, plain: b.password, action: "change", actorId: req.user.id });
    }
    if (b.resetPassword) {
      await pool.query("UPDATE front_office_staff SET password=NULL, first_login=0 WHERE id=$1 AND hospital_id=$2", [req.params.sid, req.user.hospitalId]);
      await syncPassword({ type: "front_office", id: req.params.sid, hospitalId: req.user.hospitalId, plain: null, action: "reset", actorId: req.user.id });
    }
    if (typeof b.isActive === "boolean") await pool.query("UPDATE front_office_staff SET is_active=$1 WHERE id=$2 AND hospital_id=$3", [b.isActive ? 1 : 0, req.params.sid, req.user.hospitalId]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete("/staff/:sid", haOnly, async (req, res) => {
  try {
    await ready;
    const r = await pool.query("UPDATE front_office_staff SET is_active=0, code=CASE WHEN code LIKE '%~%' THEN code ELSE code || '~' || (SELECT count(*)+1 FROM front_office_staff x WHERE x.code LIKE front_office_staff.code || '~%') END WHERE id=$1 AND hospital_id=$2 RETURNING id", [req.params.sid, req.user.hospitalId]);
    if (!r.rows.length) return res.status(404).json({ error: "Staff not found" });
    await pool.query("UPDATE hospital_staff SET is_active=0, removed_at=now() WHERE login_type='front_office' AND login_id=$1", [req.params.sid]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---- outpatients ----
router.get("/today", fo, async (req, res) => {
  try {
    await ready;
    const q = String(req.query.date || "");
    const date = /^\d{4}-\d{2}-\d{2}$/.test(q) ? q : todayIST();
    const { rows } = await pool.query(
      "SELECT b.id, b.patient_name, b.patient_age, b.patient_area, b.patient_gender, b.patient_blood_group, b.phone, b.complaint, b.doctor_id, b.doctor_name, b.date, b.session, b.token_number, b.payment_done, b.status, b.booking_source, b.checked_in_at, b.checked_in_by, b.no_show_at, b.vitals, b.vitals_at, b.fee_amount, b.fee_mode, b.fee_paid_at, d.doctor_fee, d.schedule_config, d.session_timings, (SELECT pr.status FROM prescriptions pr WHERE pr.booking_id=b.id ORDER BY pr.created_at DESC LIMIT 1) AS rx_status " +
      "FROM bookings b JOIN doctors d ON d.id=b.doctor_id WHERE d.hospital_id=$1 AND b.date=$2 AND b.status<>'cancelled' AND b.archived = FALSE " +
      "ORDER BY CASE b.session WHEN 'morning' THEN 0 WHEN 'afternoon' THEN 1 ELSE 2 END, b.doctor_name ASC, b.token_number ASC",
      [req.user.hospitalId, date]);
    res.set("Cache-Control", "no-store");
    res.json({ date, bookings: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post("/bookings/:bid/check-in", fo, async (req, res) => {
  try {
    await ready;
    const b = req.body || {};
    const cur = (await pool.query("SELECT b.status FROM bookings b JOIN doctors d ON d.id=b.doctor_id WHERE b.id=$1 AND d.hospital_id=$2", [req.params.bid, req.user.hospitalId])).rows[0];
    if (!cur) return res.status(404).json({ error: "Booking not found" });
    if (cur.status !== "confirmed") return res.status(409).json({ error: "This booking is " + cur.status + " and cannot be checked in" });
    const phone = b.phone ? String(b.phone).trim() : null;
    const complaint = b.complaint ? String(b.complaint).trim() : null;
    const age = (b.patientAge === undefined || b.patientAge === null || b.patientAge === "") ? null : Number(b.patientAge);
    if (age !== null && !(Number.isInteger(age) && age >= 0 && age <= 130)) return res.status(400).json({ error: "Enter a valid age" });
    const { rows } = await pool.query(
      "UPDATE bookings SET checked_in_at=COALESCE(checked_in_at, now()), checked_in_by=COALESCE(checked_in_by,$2), phone=COALESCE($3,phone), patient_age=COALESCE($4,patient_age), complaint=COALESCE($5,complaint) WHERE id=$1 RETURNING id, checked_in_at, phone, patient_age, complaint",
      [req.params.bid, req.user.frontOfficeStaffId || req.user.id || null, phone, age, complaint]);
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post("/bookings/:bid/no-show", fo, async (req, res) => {
  try {
    await ready;
    const r = await pool.query(
      "UPDATE bookings SET status='unvisited', no_show_at=now() WHERE id=$1 AND status='confirmed' AND NOT EXISTS (SELECT 1 FROM prescriptions pr WHERE pr.booking_id=bookings.id) AND doctor_id IN (SELECT id FROM doctors WHERE hospital_id=$2) RETURNING id",
      [req.params.bid, req.user.hospitalId]);
    if (!r.rowCount) return res.status(409).json({ error: "Cannot mark as no-show (already started or not found)" });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post("/bookings/:bid/reopen", fo, async (req, res) => {
  try {
    await ready;
    const r = await pool.query(
      "UPDATE bookings SET status='confirmed', no_show_at=NULL WHERE id=$1 AND status='unvisited' AND doctor_id IN (SELECT id FROM doctors WHERE hospital_id=$2) RETURNING id",
      [req.params.bid, req.user.hospitalId]);
    if (!r.rowCount) return res.status(409).json({ error: "Cannot reopen this booking" });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post("/bookings/:bid/undo-check-in", fo, async (req, res) => {
  try {
    await ready;
    const r = await pool.query("UPDATE bookings SET checked_in_at=NULL, checked_in_by=NULL WHERE id=$1 AND status='confirmed' AND doctor_id IN (SELECT id FROM doctors WHERE hospital_id=$2)", [req.params.bid, req.user.hospitalId]);
    if (!r.rowCount) return res.status(404).json({ error: "Booking not found" });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---- admission ----
router.get("/doctors", foPerm("ipd_patient_ops"), async (req, res) => {
  try {
    const { rows } = await pool.query("SELECT id, name, specialty FROM doctors WHERE hospital_id=$1 ORDER BY name", [req.user.hospitalId]);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.get("/beds", foPerm("ipd_patient_ops"), async (req, res) => {
  try {
    const { rows } = await pool.query(
      "SELECT b.id AS bed_id, b.bed_number, w.id AS ward_id, w.name AS ward_name FROM beds b JOIN wards w ON w.id=b.ward_id WHERE b.hospital_id=$1 AND b.status='available' AND b.reserved_booking_id IS NULL ORDER BY w.name, length(b.bed_number), b.bed_number",
      [req.user.hospitalId]);
    res.set("Cache-Control", "no-store");
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.get("/inward", foPerm("ipd_patient_ops"), async (req, res) => {
  try {
    const { rows } = await pool.query("SELECT id, patient_name, phone, age, gender, ward, bed_number, admitting_doctor_name, diagnosis, admitted_at, (SELECT uhid FROM users WHERE users.id=inward_patients.patient_user_id) AS uhid, (SELECT area FROM users WHERE users.id=inward_patients.patient_user_id) AS area FROM inward_patients WHERE hospital_id=$1 AND status='admitted' ORDER BY admitted_at DESC", [req.user.hospitalId]);
    res.set("Cache-Control", "no-store");
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Finds a patient account by UHID. The phone must match too (UHIDs are guessable),
// except for accounts the same hospital created at its own desk.
async function findPatientByUhid(db, uhidRaw, phoneRaw, hid) {
  const u = String(uhidRaw || "").trim().toUpperCase();
  const p = String(phoneRaw || "").replace(/\D/g, "").slice(-10);
  if (!u || u.length > 20) return null;
  const { rows } = await db.query("SELECT id, name, phone, gender, age, year_of_birth, uhid, walkin_hospital_id FROM users WHERE role='patient' AND upper(uhid)=$1", [u]);
  const r = rows[0];
  if (!r) return null;
  const accPhone = String(r.phone || "").replace(/\D/g, "").slice(-10);
  const ok = (p.length === 10 && accPhone === p) || (r.walkin_hospital_id && r.walkin_hospital_id === hid);
  if (!ok) return null;
  const age = r.year_of_birth ? new Date().getFullYear() - Number(r.year_of_birth) : (r.age !== null && r.age !== undefined && r.age !== "" ? Number(r.age) : null);
  return { id: r.id, name: r.name, phone: accPhone || p || null, gender: r.gender || null, age, uhid: r.uhid };
}
function patientView(r) {
  const accPhone = String(r.phone || "").replace(/\D/g, "").slice(-10);
  const age = r.year_of_birth ? new Date().getFullYear() - Number(r.year_of_birth) : (r.age !== null && r.age !== undefined && r.age !== "" ? Number(r.age) : null);
  return { name: r.name, gender: r.gender || null, age, uhid: r.uhid, phone: accPhone || null, area: r.area || null, blood_group: r.blood_group || null };
}
router.get("/patient-lookup", fo, async (req, res) => {
  try {
    const u = String(req.query.uhid || "").trim().toUpperCase();
    const p = String(req.query.phone || "").replace(/\D/g, "").slice(-10);
    const hid = req.user.hospitalId;
    if (!u && p.length !== 10) return res.status(400).json({ error: "Enter a UHID or a 10-digit phone number" });
    const cols = "id, name, phone, gender, age, year_of_birth, uhid, walkin_hospital_id, area, blood_group";
    let rows = [];
    if (u) {
      if (u.length > 20) return res.json({ patients: [] });
      const r = await pool.query("SELECT " + cols + " FROM users WHERE role='patient' AND upper(uhid)=$1", [u]);
      rows = r.rows;
    } else {
      const r = await pool.query("SELECT " + cols + " FROM users WHERE role='patient' AND right(regexp_replace(coalesce(phone,''), '\\D', '', 'g'), 10)=$1 ORDER BY uhid LIMIT 20", [p]);
      rows = r.rows;
    }
    res.set("Cache-Control", "no-store");
    res.json({ patients: rows.map(patientView) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post("/admit", foPerm("ipd_patient_ops"), async (req, res) => {
  const client = await pool.connect();
  let began = false;
  try {
    await ready;
    const b = req.body || {};
    const name = String(b.patientName || "").trim();
    if (!name) return res.status(400).json({ error: "Patient name is required" });
    if (!b.wardId || !b.bedId) return res.status(400).json({ error: "Choose a ward and bed" });
    const area = String(b.area || "").trim().slice(0, 200) || null;
    const age = (b.age === undefined || b.age === null || b.age === "") ? null : Number(b.age);
    if (age !== null && !(Number.isInteger(age) && age >= 0 && age <= 130)) return res.status(400).json({ error: "Enter a valid age" });
    const phone = b.phone ? String(b.phone).trim() : null;
    const hid = req.user.hospitalId;

    await client.query("BEGIN"); began = true;
    const bedR = await client.query("SELECT b.*, w.name AS ward_name FROM beds b JOIN wards w ON w.id=b.ward_id WHERE b.id=$1 AND b.ward_id=$2 AND b.hospital_id=$3 FOR UPDATE OF b", [b.bedId, b.wardId, hid]);
    if (!bedR.rows.length) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Bed not found" }); }
    const bed = bedR.rows[0];
    if (bed.status !== "available" || bed.reserved_booking_id) { await client.query("ROLLBACK"); return res.status(409).json({ error: "That bed is not available now. Choose another bed." }); }
    // Identity: tie the admission to an account ID, never to name or phone
    let patientUserId = null, uhid = null;
    let admitName = name, admitPhone = phone, admitGender = b.gender || null, admitAge = age;
    if (b.uhid) {
      const acc = await findPatientByUhid(client, b.uhid, phone, hid);
      if (!acc) { await client.query("ROLLBACK"); return res.status(404).json({ error: "No patient found. Check the UHID and phone number." }); }
      const dupAcc = await client.query("SELECT 1 FROM inward_patients WHERE hospital_id=$1 AND status='admitted' AND patient_user_id=$2 LIMIT 1", [hid, acc.id]);
      if (dupAcc.rows.length) { await client.query("ROLLBACK"); return res.status(409).json({ error: "This patient is already admitted." }); }
      patientUserId = acc.id; uhid = acc.uhid;
      if (area) await client.query("UPDATE users SET area=$1 WHERE id=$2 AND (area IS NULL OR area='')", [area, acc.id]);
      admitName = acc.name || name; admitPhone = acc.phone || phone;
      admitGender = acc.gender || admitGender; admitAge = acc.age !== null ? acc.age : admitAge;
    } else {
      if (phone && !b.confirmNew) {
        const sim = await client.query("SELECT ip.bed_number, u.uhid FROM inward_patients ip LEFT JOIN users u ON u.id=ip.patient_user_id WHERE ip.hospital_id=$1 AND ip.status='admitted' AND ip.phone=$2 AND lower(ip.patient_name)=lower($3) LIMIT 1", [hid, phone, name]);
        if (sim.rows.length) {
          await client.query("ROLLBACK");
          return res.status(409).json({ error: "A patient with this name and phone is already admitted (bed " + sim.rows[0].bed_number + (sim.rows[0].uhid ? ", UHID " + sim.rows[0].uhid : "") + "). Admit as a different person?" });
        }
      }
      patientUserId = "u_walkin_" + randomBytes(6).toString("hex");
      await client.query("INSERT INTO users (id, name, role, walkin_hospital_id, age, gender, area) VALUES ($1,$2,'patient',$3,$4,$5,$6)", [patientUserId, name, hid, age, b.gender || null, area]);
      const nu = await client.query("SELECT uhid FROM users WHERE id=$1", [patientUserId]);
      uhid = nu.rows[0] ? nu.rows[0].uhid : null;
    }
    let docId = null, docName = null;
    if (b.admittingDoctorId) {
      const d = await client.query("SELECT id, name FROM doctors WHERE id=$1 AND hospital_id=$2", [b.admittingDoctorId, hid]);
      if (!d.rows.length) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Doctor not found" }); }
      docId = d.rows[0].id; docName = d.rows[0].name;
    }
    const inwardId = "inward_" + randomBytes(5).toString("hex");
    await client.query(
      "INSERT INTO inward_patients (id, hospital_id, patient_name, phone, age, gender, ward, bed_number, admitting_doctor_id, admitting_doctor_name, diagnosis, notes, patient_user_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)",
      [inwardId, hid, admitName, admitPhone, admitAge, admitGender, bed.ward_name, bed.bed_number, docId, docName, b.diagnosis || null, b.notes || null, patientUserId]);
    await client.query("UPDATE beds SET status='occupied', patient_name=$1, inward_id=$2, cleaning_started_at=NULL, cleaning_ends_at=NULL, cleaning_duration_minutes=NULL, updated_at=now() WHERE id=$3", [admitName, inwardId, bed.id]);
    await client.query("COMMIT");
    res.status(201).json({ ok: true, inwardId, ward: bed.ward_name, bed: bed.bed_number, uhid, patientName: admitName, newAccount: !b.uhid });
  } catch (e) {
    if (began) { try { await client.query("ROLLBACK"); } catch (_) {} }
    res.status(500).json({ error: e.message });
  } finally { client.release(); }
});

// ---- front-desk registration (patients without the app) ----
function walkinCapacity(doc, date, session) {
  let list = doc.sessions;
  if (typeof list === "string") { try { list = JSON.parse(list); } catch { list = null; } }
  if (Array.isArray(list) && list.length && !list.includes(session)) return 0;
  return getSessionCapacity(doc, date, session);
}

router.get("/walkin/doctors", fo, async (req, res) => {
  try {
    const { rows } = await pool.query("SELECT * FROM doctors WHERE hospital_id=$1 AND COALESCE(is_active,1)<>0 ORDER BY name", [req.user.hospitalId]);
    const closedRows = (await pool.query("SELECT doctor_id, date::text AS date, session FROM token_states WHERE is_closed=1 AND date::text >= $1 AND doctor_id = ANY($2)", [todayIST(), rows.map((r) => r.id)])).rows;
    const leaveMap = await require("../services/sessionLeave").leaveKeysByDoctor(rows.map((r) => r.id), todayIST());
    res.json({ doctors: rows.map((r) => ({ closed: closedRows.filter((c) => c.doctor_id === r.id).map((c) => String(c.date).slice(0, 10) + "|" + c.session).concat(leaveMap[r.id] || []), id: r.id, name: r.name, specialty: r.specialty, schedule_config: r.schedule_config, tokens_per_session: r.tokens_per_session, session_timings: r.session_timings || r.sessionTimings || null, sessions: r.sessions ?? null })) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post("/walkin", fo, async (req, res) => {
  const client = await pool.connect();
  let began = false;
  const bad = (s, m) => Object.assign(new Error(m), { status: s });
  try {
    await ready;
    const b = req.body || {};
    const hid = req.user.hospitalId;
    let name = String(b.patientName || "").trim();
    if (!name) return res.status(400).json({ error: "Patient name is required" });
    const rawPhone = String(b.phone || "").replace(/\D/g, "");
    const phone = rawPhone ? rawPhone.slice(-10) : null;
    if (phone && phone.length !== 10) return res.status(400).json({ error: "Enter a valid 10-digit phone number" });
    const age = (b.age === undefined || b.age === null || b.age === "") ? null : Number(b.age);
    if (age !== null && !(Number.isInteger(age) && age >= 0 && age <= 130)) return res.status(400).json({ error: "Enter a valid age" });
    const session = String(b.session || "");
    if (!["morning", "afternoon", "evening"].includes(session)) return res.status(400).json({ error: "Choose a session" });
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(b.date || "")) ? b.date : todayIST();
    if (!b.doctorId) return res.status(400).json({ error: "Choose a doctor" });
    const area = String(b.patientArea || "").trim().slice(0, 200) || null;

    const dR = await client.query("SELECT id, name FROM doctors WHERE id=$1 AND hospital_id=$2", [b.doctorId, hid]);
    if (!dR.rows.length) return res.status(404).json({ error: "Doctor not found" });
    const doctor = dR.rows[0];
    const fullDoc = (await client.query("SELECT * FROM doctors WHERE id=$1", [doctor.id])).rows[0];
    if (!(walkinCapacity(fullDoc, date, session) > 0)) return res.status(400).json({ error: "This doctor does not have this session on the chosen date" });
    try { await assertSessionNotOnLeave(client, doctor.id, date, session); } catch (lv) { return res.status(lv.status || 500).json({ error: lv.message, code: lv.code }); }
    const closedR = await client.query("SELECT 1 FROM token_states WHERE doctor_id=$1 AND date::text=$2 AND session=$3 AND is_closed=1 LIMIT 1", [doctor.id, date, session]);
    if (closedR.rows.length) return res.status(409).json({ error: "The doctor has ended this session. Choose another session." });
    const hR = await client.query("SELECT name, rate_per_token FROM hospitals WHERE id=$1", [hid]);
    const hospital = hR.rows[0];
    const sessionId = doctor.id + "_" + date + "_" + session;

    await client.query("BEGIN"); began = true;
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [sessionId]);

    // Identity: an account is chosen by UHID or created new. Never reused by name and phone.
    let patientId = null, uhid = null;
    if (b.uhid) {
      const acc = await findPatientByUhid(client, b.uhid, phone, hid);
      if (!acc) throw bad(404, "No patient found. Check the UHID and phone number.");
      patientId = acc.id; uhid = acc.uhid; name = acc.name || name;
      if (area) await client.query("UPDATE users SET area=$1 WHERE id=$2 AND (area IS NULL OR area='')", [area, acc.id]);
    } else {
      if (!phone && !b.confirmNew) {
        const sameName = await client.query("SELECT 1 FROM bookings WHERE session_id=$1 AND lower(patient_name)=lower($2) AND phone IS NULL AND status<>'cancelled' AND booking_source='front_desk' LIMIT 1", [sessionId, name]);
        if (sameName.rows.length) throw bad(409, "A patient with this name already has a token in this session. Register as a different person?");
      }
      if (phone && !b.confirmNew) {
        const sim = await client.query("SELECT u.uhid FROM bookings b JOIN users u ON u.id=b.patient_id WHERE u.walkin_hospital_id=$1 AND b.phone=$2 AND lower(b.patient_name)=lower($3) LIMIT 1", [hid, phone, name]);
        if (sim.rows.length) throw bad(409, "A patient with this name and phone is already registered" + (sim.rows[0].uhid ? " (UHID " + sim.rows[0].uhid + ")" : "") + ". Register as a different person?");
      }
      patientId = "u_walkin_" + randomBytes(6).toString("hex");
      await client.query("INSERT INTO users (id, name, role, walkin_hospital_id, age, gender, phone, area) VALUES ($1,$2,'patient',$3,$4,$5,$6,$7)", [patientId, name, hid, age, ["Male", "Female", "Other"].includes(b.patientGender) ? b.patientGender : null, phone, area]);
      const nu = await client.query("SELECT uhid FROM users WHERE id=$1", [patientId]);
      uhid = nu.rows[0] ? nu.rows[0].uhid : null;
    }

    const dup = await client.query("SELECT 1 FROM bookings WHERE session_id=$1 AND patient_id=$2 AND status<>'cancelled' LIMIT 1", [sessionId, patientId]);
    if (dup.rows.length) throw bad(409, "This patient already has a token in this session");

    const mx = await client.query("SELECT COUNT(*) AS m FROM bookings WHERE session_id=$1 AND payment_done=1 AND status<>'cancelled' AND token_number<1000", [sessionId]);
    if (Number(mx.rows[0].m) >= walkinCapacity(fullDoc, date, session)) throw Object.assign(new Error("This session is fully booked"), { status: 409 });
    const { rows: maxRows } = await client.query("SELECT COALESCE(MAX(token_number), 0) AS m FROM bookings WHERE session_id=$1 AND token_number<1000", [sessionId]);
      const token = Number(maxRows[0].m) + 1;
    const bookingId = "b_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7);

    await client.query(
      "INSERT INTO bookings (id, patient_id, patient_name, doctor_id, doctor_name, hospital_name, date, session, token_number, session_id, payment_done, status, phone, complaint, patient_age, patient_area, rate_per_token, booking_source, patient_gender, patient_blood_group, checked_in_at, checked_in_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,1,'confirmed',$11,$12,$13,$14,$15,'front_desk',$16,$17,now(),$18)",
      [bookingId, patientId, name, doctor.id, doctor.name, hospital ? hospital.name : "Unknown", date, session, token, sessionId, phone, String(b.complaint || ""), age, b.patientArea || null, hospital ? hospital.rate_per_token : null, ["Male", "Female", "Other"].includes(b.patientGender) ? b.patientGender : null, b.patientBloodGroup || null, req.user.frontOfficeStaffId || req.user.id || null]);

    const ts = await client.query("SELECT token_statuses FROM token_states WHERE session_id=$1", [sessionId]);
    if (ts.rows.length) {
      const st = JSON.parse(ts.rows[0].token_statuses || "{}");
      st[token] = "red";
      await client.query("UPDATE token_states SET token_statuses=$1, updated_at=now() WHERE session_id=$2", [JSON.stringify(st), sessionId]);
    } else {
      await client.query("INSERT INTO token_states (session_id, doctor_id, date, session, token_statuses) VALUES ($1,$2,$3,$4,$5)", [sessionId, doctor.id, date, session, JSON.stringify({ [token]: "red" })]);
    }
    await client.query("COMMIT");
    if (!b.uhid && phone && ["Spouse", "Child", "Parent", "Sibling", "Other family"].includes(b.phoneRelation)) {
      try {
        const { linkFamily } = require("./patients");
        const ow = await pool.query("SELECT id FROM users WHERE role='patient' AND phone_relation IS NULL AND id<>$1 AND right(regexp_replace(coalesce(phone,''), '\\D', '', 'g'), 10)=$2", [patientId, phone]);
        for (const o of ow.rows) await linkFamily(patientId, o.id, b.phoneRelation);
        await pool.query("UPDATE users SET phone_relation=$1 WHERE id=$2", [b.phoneRelation, patientId]);
      } catch (e) { console.error("[walkin] link family error:", e.message); }
    }
    try { broadcast(sessionId, { type: "token_booked", tokenNumber: token, sessionId }); } catch (_) {}
    res.status(201).json({ ok: true, bookingId, tokenNumber: token, doctorName: doctor.name, session, date, patientName: name, uhid, newAccount: !b.uhid });
  } catch (e) {
    if (began) { try { await client.query("ROLLBACK"); } catch (_) {} }
    res.status(e.status || 500).json({ error: e.message });
  } finally { client.release(); }
});

// ---- claim code: lets a desk-registered patient open their own login ----
router.post("/claim-code", fo, async (req, res) => {
  try {
    await ready;
    const hid = req.user.hospitalId;
    const uhid = String((req.body || {}).uhid || "").trim().toUpperCase();
    const rawPhone = String((req.body || {}).phone || "").replace(/\D/g, "").slice(-10);
    if (!/^DB\d{2,}$/.test(uhid)) return res.status(400).json({ error: "Enter a valid UHID" });
    if (rawPhone.length !== 10) return res.status(400).json({ error: "Enter the patient's 10-digit phone number" });
    const { rows } = await pool.query("SELECT id, name FROM users WHERE role='patient' AND upper(uhid)=$1 AND walkin_hospital_id=$2 AND password IS NULL", [uhid, hid]);
    if (!rows.length) return res.status(404).json({ error: "No unclaimed patient from this hospital has that UHID." });
    const crypto = require("crypto");
    const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    const code = Array.from({ length: 8 }, () => alphabet[crypto.randomInt(alphabet.length)]).join("");
    const hash = await require("bcrypt").hash(code, 10);
    const phone = require("../services/sms").normalisePhone(rawPhone);
    await pool.query("DELETE FROM patient_claims WHERE user_id=$1 AND used_at IS NULL", [rows[0].id]);
    const id = "clm_" + randomBytes(8).toString("hex");
    const ins = await pool.query(
      "INSERT INTO patient_claims (id, user_id, hospital_id, phone, code_hash, expires_at, created_by) VALUES ($1,$2,$3,$4,$5, now() + interval '7 days', $6) RETURNING expires_at",
      [id, rows[0].id, hid, phone, hash, req.user.frontOfficeStaffId || req.user.id || null]);
    res.set("Cache-Control", "no-store");
    res.json({ uhid, patientName: rows[0].name, code: code.slice(0, 4) + "-" + code.slice(4), expiresAt: ins.rows[0].expires_at });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---- vitals (optional, after check-in) ----
const num = (v, lo, hi) => { if (v === undefined || v === null || v === "") return null; const n = Number(v); return Number.isFinite(n) && n >= lo && n <= hi ? n : NaN; };
router.post("/bookings/:bid/vitals", foPerm("vitals"), async (req, res) => {
  try {
    await ready;
    const b = req.body || {};
    const unit = b.tempUnit === "C" ? "C" : "F";
    const v = {
      temperature: num(b.temperature, unit === "C" ? 30 : 86, unit === "C" ? 45 : 113),
      bpSystolic: num(b.bpSystolic, 40, 300),
      bpDiastolic: num(b.bpDiastolic, 20, 200),
      pulse: num(b.pulse, 20, 300),
      spo2: num(b.spo2, 50, 100),
      weight: num(b.weight, 0.5, 400),
    };
    if (Object.values(v).some(x => Number.isNaN(x))) return res.status(400).json({ error: "One of the readings is out of range" });
    const out = {};
    for (const k in v) if (v[k] !== null) out[k] = v[k];
    if ((out.bpSystolic !== undefined) !== (out.bpDiastolic !== undefined)) return res.status(400).json({ error: "Enter both BP values" });
    if (out.temperature !== undefined) out.tempUnit = unit;
    const notes = b.notes ? String(b.notes).trim().slice(0, 300) : "";
    if (notes) out.notes = notes;
    if (!Object.keys(out).length) return res.status(400).json({ error: "Enter at least one reading" });
    const r = await pool.query(
      "UPDATE bookings SET vitals=$2::jsonb, vitals_at=now(), vitals_by=$3 WHERE id=$1 AND status='confirmed' AND checked_in_at IS NOT NULL AND doctor_id IN (SELECT id FROM doctors WHERE hospital_id=$4) RETURNING id, vitals, vitals_at",
      [req.params.bid, JSON.stringify(out), req.user.frontOfficeStaffId || req.user.id || null, req.user.hospitalId]);
    if (!r.rowCount) return res.status(409).json({ error: "Check the patient in first" });
    res.json(r.rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---- doctor: my patients for a date, with arrival + vitals ----
function docOnly(req, res, next) {
  requireAuth(req, res, () => {
    if (req.user.role !== "doctor" || !req.user.doctorId) return res.status(403).json({ error: "Doctor access required" });
    next();
  });
}
router.get("/my-patients", docOnly, async (req, res) => {
  try {
    await ready;
    const q = String(req.query.date || "");
    const date = /^\d{4}-\d{2}-\d{2}$/.test(q) ? q : todayIST();
    const { rows } = await pool.query(
      "SELECT id, patient_name, patient_age, phone, complaint, session, token_number, status, checked_in_at, vitals, vitals_at FROM bookings WHERE doctor_id=$1 AND date=$2 AND status<>'cancelled' AND archived = FALSE " +
      "ORDER BY CASE session WHEN 'morning' THEN 0 WHEN 'afternoon' THEN 1 ELSE 2 END, token_number ASC",
      [req.user.doctorId, date]);
    res.set("Cache-Control", "no-store");
    res.json({ date, bookings: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---- consultation fee (desk) ----
router.post("/bookings/:bid/fee", fo, async (req, res) => {
  try {
    await ready;
    const b = req.body || {};
    const mode = String(b.mode || "").toLowerCase();
    if (!["cash", "upi", "card"].includes(mode)) return res.status(400).json({ error: "Choose cash, UPI or card" });
    const cur = (await pool.query("SELECT b.status, b.checked_in_at, b.fee_paid_at, d.doctor_fee FROM bookings b JOIN doctors d ON d.id=b.doctor_id WHERE b.id=$1 AND d.hospital_id=$2", [req.params.bid, req.user.hospitalId])).rows[0];
    if (!cur) return res.status(404).json({ error: "Booking not found" });
    if (cur.fee_paid_at) return res.status(409).json({ error: "Fee already collected" });
    if (!cur.checked_in_at) return res.status(409).json({ error: "Check the patient in first" });
    if (cur.status === "cancelled" || cur.status === "unvisited") return res.status(409).json({ error: "This booking is " + cur.status });
    const amt = (b.amount === undefined || b.amount === null || b.amount === "") ? cur.doctor_fee : Number(b.amount);
    if (amt === null || amt === undefined || !Number.isFinite(Number(amt)) || Number(amt) < 0 || Number(amt) > 100000) return res.status(400).json({ error: "Enter a valid amount (doctor fee is not set)" });
    const r = await pool.query("UPDATE bookings SET fee_amount=$2, fee_mode=$3, fee_paid_at=now(), fee_by=$4 WHERE id=$1 AND fee_paid_at IS NULL RETURNING id, fee_amount, fee_mode, fee_paid_at", [req.params.bid, Number(amt), mode, req.user.frontOfficeStaffId || req.user.id || null]);
    if (!r.rowCount) return res.status(409).json({ error: "Fee already collected" });
    res.json(r.rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.get("/fees/summary", fo, async (req, res) => {
  try {
    await ready;
    const q = String(req.query.date || "");
    const date = /^\d{4}-\d{2}-\d{2}$/.test(q) ? q : todayIST();
    const { rows } = await pool.query("SELECT COALESCE(b.fee_mode,'') AS mode, COUNT(*)::int AS count, COALESCE(SUM(b.fee_amount),0) AS total FROM bookings b JOIN doctors d ON d.id=b.doctor_id WHERE d.hospital_id=$1 AND b.date=$2 AND b.fee_paid_at IS NOT NULL AND b.status='completed' GROUP BY b.fee_mode", [req.user.hospitalId, date]);
    res.set("Cache-Control", "no-store");
    res.json({ date, modes: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---- full patient profile for the front desk popup (this hospital only) ----
const OPD_SELECT = "SELECT b.id, b.date, b.session, b.token_number, b.doctor_id, b.doctor_name, d.specialty, b.status, b.complaint, b.payment_done, b.patient_name, b.patient_age, b.patient_gender, b.patient_area, b.patient_blood_group FROM bookings b JOIN doctors d ON d.id=b.doctor_id";
const IPD_SELECT = "SELECT ip.id, ip.ward, ip.bed_number, ip.admitting_doctor_id, ip.admitting_doctor_name, ip.diagnosis, ip.status, ip.admitted_at, ip.discharged_at, ip.patient_name, ip.age, ip.gender, d.specialty FROM inward_patients ip LEFT JOIN doctors d ON d.id=ip.admitting_doctor_id";
router.get("/patient-profile", fo, async (req, res) => {
  try {
    const hid = req.user.hospitalId;
    const inwardId = String(req.query.inwardId || "").trim();
    const uhid = String(req.query.uhid || "").trim().toUpperCase();
    const phone = String(req.query.phone || "").replace(/\D/g, "").slice(-10);
    const name = String(req.query.name || "").trim().toLowerCase().replace(/\s+/g, " ");
    const UCOLS = "id, name, phone, gender, age, year_of_birth, uhid, area, blood_group, walkin_hospital_id";
    let user = null;
    if (inwardId) {
      const r = await pool.query("SELECT u.id, u.name, u.phone, u.gender, u.age, u.year_of_birth, u.uhid, u.area, u.blood_group, u.walkin_hospital_id FROM inward_patients ip JOIN users u ON u.id=ip.patient_user_id WHERE ip.id=$1 AND ip.hospital_id=$2", [inwardId, hid]);
      user = r.rows[0] || null;
    }
    if (!user && uhid && uhid.length <= 20) {
      const r = await pool.query("SELECT " + UCOLS + " FROM users WHERE role='patient' AND upper(uhid)=$1", [uhid]);
      user = r.rows[0] || null;
    }
    const bPhone = "right(regexp_replace(coalesce(b.phone,''), '\\D', '', 'g'), 10)";
    const bName = "lower(regexp_replace(trim(b.patient_name), '\\s+', ' ', 'g'))";
    const iPhone = "right(regexp_replace(coalesce(ip.phone,''), '\\D', '', 'g'), 10)";
    const iName = "lower(regexp_replace(trim(ip.patient_name), '\\s+', ' ', 'g'))";
    let opd = [], ipd = [];
    if (user) {
      opd = (await pool.query(OPD_SELECT + " WHERE d.hospital_id=$1 AND (b.patient_id=$2 OR b.for_user_id=$2) ORDER BY b.date DESC, b.token_number DESC LIMIT 300", [hid, user.id])).rows;
      ipd = (await pool.query(IPD_SELECT + " WHERE ip.hospital_id=$1 AND ip.patient_user_id=$2 ORDER BY ip.admitted_at DESC LIMIT 100", [hid, user.id])).rows;
    } else {
      if (phone.length === 10 && name) {
        opd = (await pool.query(OPD_SELECT + " WHERE d.hospital_id=$1 AND " + bPhone + "=$2 AND " + bName + "=$3 ORDER BY b.date DESC, b.token_number DESC LIMIT 300", [hid, phone, name])).rows;
        ipd = (await pool.query(IPD_SELECT + " WHERE ip.hospital_id=$1 AND " + iPhone + "=$2 AND " + iName + "=$3 ORDER BY ip.admitted_at DESC LIMIT 100", [hid, phone, name])).rows;
      }
      if (inwardId && !ipd.some(r => r.id === inwardId)) {
        const r = await pool.query(IPD_SELECT + " WHERE ip.hospital_id=$1 AND ip.id=$2", [hid, inwardId]);
        ipd = ipd.concat(r.rows);
      }
    }
    // Privacy: only show patients who actually have a record at this hospital.
    if (!opd.length && !ipd.length && !(user && user.walkin_hospital_id === hid))
      return res.status(404).json({ error: "No record of this patient at this hospital" });

    const ageOf = (yob, a) => yob && /^\d{4}$/.test(String(yob)) ? new Date().getFullYear() - Number(yob) : (a !== null && a !== undefined && a !== "" ? Number(a) : null);
    const o0 = opd[0] || {}, i0 = ipd[0] || {};
    const patient = user ? {
      name: user.name, uhid: user.uhid || null, gender: user.gender || o0.patient_gender || i0.gender || null,
      age: ageOf(user.year_of_birth, user.age),
      phone: String(user.phone || "").replace(/\D/g, "").slice(-10) || null,
      area: user.area || (opd.find(r => r.patient_area) || {}).patient_area || null,
      blood_group: user.blood_group || (opd.find(r => r.patient_blood_group) || {}).patient_blood_group || null,
    } : {
      name: i0.patient_name || o0.patient_name || "", uhid: null, gender: i0.gender || o0.patient_gender || null,
      age: i0.age != null ? Number(i0.age) : (o0.patient_age != null ? Number(o0.patient_age) : null),
      phone: phone || null,
      area: (opd.find(r => r.patient_area) || {}).patient_area || null,
      blood_group: (opd.find(r => r.patient_blood_group) || {}).patient_blood_group || null,
    };

    const docs = new Map();
    const bump = (key, nm, spec, kind, when) => {
      if (!nm) return;
      const d = docs.get(key) || { name: nm, specialty: spec || "", opd: 0, ipd: 0, last: "" };
      d[kind]++;
      const w = when ? new Date(when).toISOString() : "";
      if (w > d.last) d.last = w;
      if (!d.specialty && spec) d.specialty = spec;
      docs.set(key, d);
    };
    for (const r of opd) if (r.status !== "cancelled") bump(r.doctor_id || r.doctor_name, r.doctor_name, r.specialty, "opd", r.date);
    for (const r of ipd) bump(r.admitting_doctor_id || r.admitting_doctor_name, r.admitting_doctor_name, r.specialty, "ipd", r.admitted_at);

    res.set("Cache-Control", "no-store");
    res.json({
      patient,
      opd: opd.map(r => ({ id: r.id, date: r.date, session: r.session, token_number: r.token_number, doctor_name: r.doctor_name, specialty: r.specialty || "", status: r.status, complaint: r.complaint || "", paid: !!r.payment_done })),
      ipd: ipd.map(r => ({ id: r.id, ward: r.ward || "", bed_number: r.bed_number || "", doctor_name: r.admitting_doctor_name || "", diagnosis: r.diagnosis || "", status: r.status, admitted_at: r.admitted_at, discharged_at: r.discharged_at })),
      doctors: Array.from(docs.values()).sort((a, b) => (b.opd + b.ipd) - (a.opd + a.ipd)),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
