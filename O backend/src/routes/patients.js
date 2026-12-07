"use strict";
const express = require("express");
const { pool } = require("../db/init");
const { requireAdmin, requireAuth } = require("../middleware/auth");
const bcrypt = require("bcrypt");

const router = express.Router();

router.get("/", requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query(
      "SELECT id, name, email, uhid, created_at FROM users WHERE role='patient' ORDER BY created_at DESC LIMIT 500"
    );
    res.json(rows.map(r => ({ id: r.id, name: r.name, email: r.email || "", uhid: r.uhid || "", createdAt: r.created_at })));
  } catch (err) {
    console.error("[patients GET /]", err.message);
    res.status(500).json({ error: err.message });
  }
});


// ── POST /api/patients/:id/recovery-code — admin issues a one-time code ──────
router.post("/:id/recovery-code", requireAdmin, async (req, res) => {
  try {
    const rec = require("../services/patientRecovery");
    await rec.ensureTable();
    const { rows } = await pool.query("SELECT id, name, uhid FROM users WHERE id=$1 AND role='patient'", [req.params.id]);
    const u = rows[0];
    if (!u) return res.status(404).json({ error: "Patient not found" });
    const code = rec.newCode();
    const expires = new Date(Date.now() + rec.TTL_MINUTES * 60 * 1000);
    await pool.query("DELETE FROM patient_recovery_codes WHERE user_id=$1", [u.id]);
    await pool.query(
      "INSERT INTO patient_recovery_codes (id, user_id, code_hash, expires_at, created_by) VALUES ($1,$2,$3,$4,$5)",
      ["rc_" + require("crypto").randomUUID(), u.id, rec.hashCode(u.id, code), expires, (req.user && req.user.id) || null]
    );
    try {
      await pool.query(
        "INSERT INTO data_access_audit (id, actor_id, actor_role, action, resource_type, resource_id, patient_id, ip) VALUES (gen_random_uuid(),$1,$2,'admin.patient_recovery_code','user',$3,$3,$4)",
        [(req.user && req.user.id) || null, (req.user && req.user.role) || null, u.id, req.headers["cf-connecting-ip"] || req.ip || null]
      );
    } catch (_) {}
    res.json({ code, expiresAt: expires.toISOString(), uhid: u.uhid || "", name: u.name });
  } catch (err) {
    console.error("[patients recovery-code]", err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── PATCH /api/patients/profile — save name, phone, age ──────────────────────
const { sendPushToPatient } = require("../services/push");
let phoneReqReady = null;
function ensurePhoneReq() {
  if (!phoneReqReady) phoneReqReady = pool.query("CREATE TABLE IF NOT EXISTS phone_share_requests (id TEXT PRIMARY KEY, requester_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, phone TEXT NOT NULL, relation TEXT, status TEXT NOT NULL DEFAULT 'pending', created_at TIMESTAMPTZ NOT NULL DEFAULT now(), decided_at TIMESTAMPTZ)");
  return phoneReqReady;
}
function famLabel(kind, gender, personIsOlder) {
  const g = String(gender || "").toLowerCase();
  const pick = (m, f) => g === "male" ? m : g === "female" ? f : "Other";
  if (kind === "spouse") return "Spouse";
  if (kind === "sibling") return pick("Brother", "Sister");
  if (kind === "child") return personIsOlder ? pick("Father", "Mother") : pick("Son", "Daughter");
  if (kind === "parent") return personIsOlder ? pick("Son", "Daughter") : pick("Father", "Mother");
  return "Other";
}
async function linkFamily(requesterId, ownerId, relation) {
  console.log("[linkFamily] start", requesterId, ownerId, relation);
  const { rows } = await pool.query("SELECT * FROM users WHERE id = ANY($1)", [[requesterId, ownerId]]);
  const rq = rows.find(r => r.id === requesterId);
  const ow = rows.find(r => r.id === ownerId);
  console.log("[linkFamily] found users:", !!rq, !!ow);
  if (!rq || !ow) return;
  const kind = { Spouse: "spouse", Child: "child", Parent: "parent", Sibling: "sibling" }[relation] || "other";
  const add = async (toUser, person, label) => {
    const dup = await pool.query("SELECT 1 FROM family_members WHERE user_id=$1 AND lower(name)=lower($2) AND relation<>'Self' LIMIT 1", [toUser, person.name]);
    if (dup.rows.length) return;
    await pool.query("INSERT INTO family_members (id, user_id, relation, name, year_of_birth, gender, blood_group) VALUES ($1,$2,$3,$4,$5,$6,$7)",
      ["fm_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8), toUser, label, person.name, person.year_of_birth || null, person.gender || null, person.blood_group || null]);
  };
  // Owner sees the requester; the requester is the "child/parent" the person selected.
  await add(ownerId, rq, famLabel(kind, rq.gender, false));
  // Requester sees the owner as the reverse relation.
  await add(requesterId, ow, famLabel(kind, ow.gender, true));
  console.log("[linkFamily] done");
}
router.get("/phone-requests", requireAuth, async (req, res) => {
  try {
    await ensurePhoneReq();
    const { rows } = await pool.query("SELECT r.id, r.relation, r.created_at, u.name AS requester_name FROM phone_share_requests r JOIN users u ON u.id=r.requester_id WHERE r.owner_id=$1 AND r.status='pending' ORDER BY r.created_at DESC", [req.user.id]);
    return res.json({ requests: rows });
  } catch (err) {
    console.error("[phone-requests] list error:", err.message);
    return res.status(500).json({ error: "Failed to load requests" });
  }
});
router.post("/phone-requests/:id/decide", requireAuth, async (req, res) => {
  try {
    await ensurePhoneReq();
    const approve = !!(req.body && req.body.approve === true);
    const { rows } = await pool.query("UPDATE phone_share_requests SET status=$1, decided_at=now() WHERE id=$2 AND owner_id=$3 AND status='pending' RETURNING requester_id, relation", [approve ? "approved" : "rejected", req.params.id, req.user.id]);
    if (!rows.length) return res.status(404).json({ error: "Request not found" });
    if (approve) { try { await linkFamily(rows[0].requester_id, req.user.id, rows[0].relation); } catch (e) { console.error("[phone-requests] link family error:", e.message); } }
    sendPushToPatient(rows[0].requester_id, { title: approve ? "Phone number approved" : "Phone number request rejected", body: approve ? "You can now save your profile with this phone number." : "The owner did not approve this phone number.", data: { tag: "phone-request" } }).catch(() => {});
    return res.json({ success: true });
  } catch (err) {
    console.error("[phone-requests] decide error:", err.message);
    return res.status(500).json({ error: "Failed to save your answer" });
  }
});
router.patch("/profile", requireAuth, async (req, res) => {
  if (req.user.role !== "patient")
    return res.status(403).json({ error: "Patients only" });

  const { name, phone, yearOfBirth, age, area, bloodGroup, gender } = req.body;
  const thisYear = new Date().getFullYear();
  let yob = null;
  let calcAge = null;
  if (yearOfBirth !== undefined && yearOfBirth !== null && yearOfBirth !== "") {
    yob = Number(yearOfBirth);
    if (!Number.isInteger(yob) || yob < thisYear - 120 || yob > thisYear)
      return res.status(400).json({ error: "Enter a valid 4-digit year of birth" });
    calcAge = thisYear - yob;
  } else {
    calcAge = age ?? null;
  }
  const areaVal = typeof area === "string" && area.trim() ? area.trim().slice(0, 60) : null;
  const BLOOD_GROUPS = ["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-", "Unknown"];
  if (bloodGroup && !BLOOD_GROUPS.includes(bloodGroup))
    return res.status(400).json({ error: "Invalid blood group" });
  const bgVal = bloodGroup || null;
  const GENDERS = ["Male", "Female", "Other"];
  if (gender && !GENDERS.includes(gender))
    return res.status(400).json({ error: "Invalid gender" });
  const genderVal = gender || null;
  if (!phone || !name)
    return res.status(400).json({ error: "name and phone are required" });

  const normalised = phone.replace(/\D/g, "").slice(-10);
  if (normalised.length !== 10)
    return res.status(400).json({ error: "Enter a valid 10-digit phone number" });

  try {
    const curRow = await pool.query("SELECT phone FROM users WHERE id=$1", [req.user.id]);
    const unchanged = !!curRow.rows[0] && String(curRow.rows[0].phone || "").replace(/\D/g, "").slice(-10) === normalised;
    const { rows: others } = await pool.query(
      "SELECT id, name, uhid FROM users WHERE phone=$1 AND role='patient' AND id<>$2",
      [normalised, req.user.id]
    );
    const rel = typeof req.body.phoneRelation === "string" ? req.body.phoneRelation.trim() : "";
    const RELATIONS = ["Spouse", "Child", "Parent", "Sibling", "Other family"];
    const shared = !unchanged && others.length > 0;
    if (shared && !RELATIONS.includes(rel))
      return res.status(409).json({ code: "PHONE_SHARED", error: "This phone number is already used by another account. Select how you are related. The owner will be asked to approve.", relations: RELATIONS });
    if (shared) {
      await ensurePhoneReq();
      const ok = await pool.query("SELECT 1 FROM phone_share_requests WHERE requester_id=$1 AND phone=$2 AND status='approved' LIMIT 1", [req.user.id, normalised]);
      if (!ok.rows.length) {
        const pend = await pool.query("SELECT 1 FROM phone_share_requests WHERE requester_id=$1 AND phone=$2 AND status='pending' LIMIT 1", [req.user.id, normalised]);
        if (!pend.rows.length) {
          for (const o of others) {
            await pool.query("INSERT INTO phone_share_requests (id, requester_id, owner_id, phone, relation) VALUES ($1,$2,$3,$4,$5)", ["psr_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8), req.user.id, o.id, normalised, rel]);
            sendPushToPatient(o.id, { title: "Phone number request", body: name.trim() + " wants to use your phone number on their account. Open the app to approve or reject.", data: { tag: "phone-request" } }).catch(() => {});
          }
        }
        return res.status(409).json({ code: "PHONE_APPROVAL_PENDING", error: "Request sent to the owner of this number. You can save after they approve it in their app." });
      }
    }
    if (!unchanged) await pool.query("UPDATE users SET phone_relation=$1 WHERE id=$2", [shared ? rel : null, req.user.id]);
    await pool.query(
      "UPDATE users SET name=$1, phone=$2, age=$3, year_of_birth=COALESCE($4, year_of_birth), area=COALESCE($6, area), blood_group=COALESCE($7, blood_group), gender=COALESCE($8, gender) WHERE id=$5",
      [name.trim(), normalised, calcAge, yob, req.user.id, areaVal, bgVal, genderVal]
    );
    // Keep the "Self" family member in step with the profile
    try {
      await pool.query(
        "UPDATE family_members f SET name=u.name, year_of_birth=CASE WHEN u.year_of_birth::text ~ '^[0-9]{4}$' THEN u.year_of_birth::text::int ELSE f.year_of_birth END, gender=COALESCE(NULLIF(u.gender,''), f.gender), blood_group=COALESCE(NULLIF(u.blood_group,''), f.blood_group) FROM users u WHERE u.id=$1 AND f.user_id=u.id AND f.relation='Self'",
        [req.user.id]
      );
    } catch (e) { console.error("[profile] self sync error:", e.message); }
    // Also patch bookings so future queries pick up the right name
    await pool.query(
      "UPDATE bookings SET patient_name=$1, phone=$2 WHERE patient_id=$3",
      [name.trim(), normalised, req.user.id]
    );
    return res.json({ success: true });
  } catch (err) {
    console.error("[profile] patch error:", err.message);
    if (err.code === "23505")
      return res.status(409).json({ error: "This phone number is already used by another account. Use a different number." });
    return res.status(500).json({ error: "Failed to update profile" });
  }
});


// ── GET /api/patients/profile — fetch saved profile for autofill ─────────────
router.get("/profile", requireAuth, async (req, res) => {
  if (req.user.role !== "patient")
    return res.status(403).json({ error: "Patients only" });
  try {
    const { rows } = await pool.query(
      "SELECT name, phone, age, year_of_birth, preferred_language, uhid, password_set, area, blood_group, gender FROM users WHERE id=$1",
      [req.user.id]
    );
    const u = rows[0] || {};
    const thisYear = new Date().getFullYear();
    const liveAge = u.year_of_birth ? thisYear - Number(u.year_of_birth) : (u.age != null ? Number(u.age) : null);
    const isComplete = !!(u.name && u.phone && (u.year_of_birth || u.age));
    return res.json({
      name: u.name || "",
      phone: u.phone || "",
      age: liveAge != null ? String(liveAge) : "",
      yearOfBirth: u.year_of_birth ? String(u.year_of_birth) : "",
      uhid: u.uhid || "",
      area: u.area || "",
      bloodGroup: u.blood_group || "",
      gender: u.gender || "",
      hasPassword: Number(u.password_set ?? 1) !== 0,
      preferredLanguage: u.preferred_language === "ta" ? "ta" : "en",
      isComplete,
    });
  } catch (err) {
    console.error("[profile] get error:", err.message);
    return res.status(500).json({ error: "Failed to load profile" });
  }
});

// PATCH /api/patients/language - save the patient's preferred site language
router.patch("/language", requireAuth, async (req, res) => {
  if (req.user.role !== "patient")
    return res.status(403).json({ error: "Patients only" });
  const lang = req.body && req.body.preferredLanguage;
  if (lang !== "en" && lang !== "ta")
    return res.status(400).json({ error: "preferredLanguage must be 'en' or 'ta'" });
  try {
    await pool.query("UPDATE users SET preferred_language=$1 WHERE id=$2", [lang, req.user.id]);
    return res.json({ success: true, preferredLanguage: lang });
  } catch (err) {
    console.error("[language] patch error:", err.message);
    return res.status(500).json({ error: "Failed to save language" });
  }
});

router.linkFamily = linkFamily;
module.exports = router;

// ── DELETE patient permanently ────────────────────────────────────────────────
// -- POST /api/patients/me/delete: patient deletes (anonymises) their own account --
router.post("/me/delete", requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    const uid = req.user && req.user.id;
    if (!uid || req.user.role !== "patient") return res.status(403).json({ error: "Only patient accounts can be deleted here." });
    const found = await client.query("SELECT id, password, password_set FROM users WHERE id=$1 AND role=$2", [uid, "patient"]);
    const u = found.rows[0];
    if (!u) return res.status(404).json({ error: "Account not found." });
    if (Number(u.password_set) === 0) {
      if (String((req.body || {}).confirm || "").trim() !== "DELETE") return res.status(400).json({ error: "Type DELETE to confirm." });
    } else {
      const given = String((req.body || {}).password || "");
      if (!given || !(await bcrypt.compare(given, u.password || ""))) return res.status(403).json({ error: "Incorrect password." });
    }
    const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
    const open = await client.query("SELECT (SELECT count(*) FROM bookings WHERE patient_id=$1 AND status=$2 AND date >= $3) AS b, (SELECT count(*) FROM lab_bookings WHERE patient_id=$1 AND status IN ($4,$5)) AS l, (SELECT count(*) FROM ambulance_bookings WHERE patient_id=$1 AND status IN ($6,$7,$8)) AS a", [uid, "confirmed", today, "booked", "technician_assigned", "requested", "dispatched", "en_route"]);
    const o = open.rows[0];
    if (Number(o.b) + Number(o.l) + Number(o.a) > 0) return res.status(409).json({ error: "You have an upcoming appointment, lab test or ambulance request. Please cancel it or wait until it is finished, then delete your account." });
    const gone = "Deleted user";
    const dead = await bcrypt.hash("deleted_" + uid + "_" + Date.now() + "_" + Math.random(), 10);
    await client.query("BEGIN");
    await client.query("UPDATE users SET name=$2, email=NULL, phone=NULL, password=$3, password_set=1, phone_verified=0, year_of_birth=NULL, area=NULL, blood_group=NULL, gender=NULL, abha_id=NULL, abha_linked_at=NULL, walkin_hospital_id=NULL WHERE id=$1", [uid, gone, dead]);
    await client.query("UPDATE bookings SET patient_name=$2, phone=NULL WHERE patient_id=$1", [uid, gone]);
    await client.query("UPDATE lab_bookings SET patient_name=$2, phone=$3, address=NULL, notes=NULL WHERE patient_id=$1", [uid, gone, ""]);
    await client.query("UPDATE ambulance_bookings SET patient_name=$2, phone=$3, pickup_address=$4, landmark=NULL, latitude=NULL, longitude=NULL, notes=NULL WHERE patient_id=$1", [uid, gone, "", "Removed"]);
    await client.query("UPDATE prescriptions SET patient_name=$2 WHERE patient_id=$1", [uid, gone]);
    const wipe = async (table, col) => {
      const t = await client.query("SELECT to_regclass($1) AS t", ["public." + table]);
      if (t.rows[0].t) await client.query("DELETE FROM " + table + " WHERE " + col + "=$1", [uid]);
    };
    await wipe("family_members", "user_id");
    await wipe("fcm_tokens", "patient_id");
    await wipe("patient_insurance", "user_id");
    await wipe("phone_share_requests", "requester_id");
    await wipe("patient_recovery_codes", "user_id");
    await client.query("COMMIT");
    console.log("[patients] self-deleted (anonymised) " + uid);
    return res.json({ success: true });
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch (e) {}
    console.error("[patients me/delete]", err.message);
    return res.status(500).json({ error: "Could not delete the account. Please contact support." });
  } finally {
    client.release();
  }
});

router.delete("/:id", requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    // Delete patient's bookings first
    await pool.query("DELETE FROM bookings WHERE patient_id = $1", [id]);
    // Delete the patient account
    const result = await pool.query("DELETE FROM users WHERE id = $1 AND role = 'patient'", [id]);
    if (result.rowCount === 0)
      return res.status(404).json({ error: "Patient not found" });
    console.log(`[patients] Deleted patient ${id} and their bookings`);
    res.json({ success: true, deleted: id });
  } catch (err) {
    console.error("[patients DELETE]", err.message);
    res.status(500).json({ error: err.message });
  }
});
