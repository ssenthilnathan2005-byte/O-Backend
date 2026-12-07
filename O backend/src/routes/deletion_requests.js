"use strict";
// Patient asks to delete their account -> founder (admin) approves or rejects.
// Approve = anonymise the account (same rules as before), never a hard delete.
const express = require("express");
const { pool } = require("../db/init");
const { requireAuth, requireAdmin } = require("../middleware/auth");
let bcrypt;
try { bcrypt = require("bcrypt"); } catch (e) { bcrypt = require("bcryptjs"); }

const router = express.Router();
const GONE = "Deleted user";

let ready = null;
function ensureTable() {
  if (!ready) {
    ready = pool.query(`
      CREATE TABLE IF NOT EXISTS deletion_requests (
        id         TEXT PRIMARY KEY,
        user_id    TEXT NOT NULL,
        uhid       TEXT,
        name       TEXT,
        phone      TEXT,
        email      TEXT,
        status     TEXT NOT NULL DEFAULT 'new',
        notes      TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`).catch((e) => { ready = null; throw e; });
  }
  return ready;
}

// Patient: send a deletion request (needs login + password, or DELETE for Google-only accounts)
router.post("/", requireAuth, async (req, res) => {
  try {
    const uid = req.user && req.user.id;
    if (!uid || req.user.role !== "patient") return res.status(403).json({ error: "Only patient accounts can request deletion." });
    await ensureTable();
    const found = await pool.query("SELECT id, name, phone, email, uhid, password, password_set FROM users WHERE id=$1 AND role=$2", [uid, "patient"]);
    const u = found.rows[0];
    if (!u) return res.status(404).json({ error: "Account not found." });
    const b = req.body || {};
    if (Number(u.password_set) === 0) {
      if (String(b.confirm || "").trim() !== "DELETE") return res.status(400).json({ error: "Type DELETE to confirm." });
    } else {
      const given = String(b.password || "");
      if (!given || !(await bcrypt.compare(given, u.password || ""))) return res.status(403).json({ error: "Incorrect password." });
    }
    const dup = await pool.query("SELECT id FROM deletion_requests WHERE user_id=$1 AND status='new' LIMIT 1", [uid]);
    if (!dup.rows.length) {
      const id = "dr_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7);
      await pool.query(
        "INSERT INTO deletion_requests (id, user_id, uhid, name, phone, email) VALUES ($1,$2,$3,$4,$5,$6)",
        [id, uid, u.uhid || null, u.name || null, u.phone || null, u.email || null]
      );
    }
    return res.json({ ok: true });
  } catch (err) {
    console.error("[deletion-requests create]", err.message);
    return res.status(500).json({ error: "Could not send the request. Please try again." });
  }
});

// Founder: list requests
router.get("/", requireAdmin, async (req, res) => {
  try {
    await ensureTable();
    const st = String(req.query.status || "");
    const where = ["new", "done", "rejected"].includes(st) ? "WHERE status=$1" : "";
    const list = await pool.query(
      "SELECT id, user_id, uhid, name, phone, email, status, notes, created_at FROM deletion_requests " + where + " ORDER BY created_at DESC LIMIT 200",
      where ? [st] : []
    );
    const cnt = await pool.query("SELECT status, COUNT(*)::int AS n FROM deletion_requests GROUP BY status");
    const counts = { new: 0, done: 0, rejected: 0 };
    cnt.rows.forEach((r) => { if (r.status in counts) counts[r.status] = r.n; });
    return res.json({
      requests: list.rows.map((r) => ({
        id: r.id, uhid: r.uhid, name: r.name, phone: r.phone, email: r.email,
        status: r.status, notes: r.notes, createdAt: r.created_at,
      })),
      counts,
    });
  } catch (err) {
    console.error("[deletion-requests list]", err.message);
    return res.status(500).json({ error: "Could not load requests." });
  }
});

// Founder: approve (anonymise the account) or reject
router.patch("/:id", requireAdmin, async (req, res) => {
  const client = await pool.connect();
  try {
    await ensureTable();
    const action = String((req.body || {}).action || "");
    const notes = String((req.body || {}).notes || "").slice(0, 500);
    const rq = await client.query("SELECT * FROM deletion_requests WHERE id=$1", [req.params.id]);
    const r = rq.rows[0];
    if (!r) return res.status(404).json({ error: "Request not found." });
    if (r.status !== "new") return res.status(409).json({ error: "This request is already " + r.status + "." });

    if (action === "reject") {
      await client.query("UPDATE deletion_requests SET status='rejected', notes=$2, updated_at=now() WHERE id=$1", [r.id, notes || null]);
      return res.json({ ok: true });
    }
    if (action !== "approve") return res.status(400).json({ error: "Unknown action." });

    const uid = r.user_id;
    const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
    const open = await client.query(
      "SELECT (SELECT count(*) FROM bookings WHERE patient_id=$1 AND status=$2 AND date >= $3) AS b, (SELECT count(*) FROM lab_bookings WHERE patient_id=$1 AND status IN ($4,$5)) AS l, (SELECT count(*) FROM ambulance_bookings WHERE patient_id=$1 AND status IN ($6,$7,$8)) AS a",
      [uid, "confirmed", today, "booked", "technician_assigned", "requested", "dispatched", "en_route"]
    );
    const o = open.rows[0];
    if (Number(o.b) + Number(o.l) + Number(o.a) > 0) {
      return res.status(409).json({ error: "This patient has an upcoming appointment, lab test or ambulance request. Reject for now, or wait until it is finished." });
    }
    const dead = await bcrypt.hash("deleted_" + uid + "_" + Date.now() + "_" + Math.random(), 10);
    await client.query("BEGIN");
    await client.query("UPDATE users SET name=$2, email=NULL, phone=NULL, password=$3, password_set=1, phone_verified=0, year_of_birth=NULL, area=NULL, blood_group=NULL, gender=NULL, abha_id=NULL, abha_linked_at=NULL, walkin_hospital_id=NULL WHERE id=$1 AND role='patient'", [uid, GONE, dead]);
    await client.query("UPDATE bookings SET patient_name=$2, phone=NULL WHERE patient_id=$1", [uid, GONE]);
    await client.query("UPDATE lab_bookings SET patient_name=$2, phone=$3, address=NULL, notes=NULL WHERE patient_id=$1", [uid, GONE, ""]);
    await client.query("UPDATE ambulance_bookings SET patient_name=$2, phone=$3, pickup_address=$4, landmark=NULL, latitude=NULL, longitude=NULL, notes=NULL WHERE patient_id=$1", [uid, GONE, "", "Removed"]);
    await client.query("UPDATE prescriptions SET patient_name=$2 WHERE patient_id=$1", [uid, GONE]);
    const wipe = async (table, col) => {
      const t = await client.query("SELECT to_regclass($1) AS t", ["public." + table]);
      if (t.rows[0].t) await client.query("DELETE FROM " + table + " WHERE " + col + "=$1", [uid]);
    };
    await wipe("family_members", "user_id");
    await wipe("fcm_tokens", "patient_id");
    await wipe("patient_insurance", "user_id");
    await wipe("phone_share_requests", "requester_id");
    await wipe("patient_recovery_codes", "user_id");
    await client.query("UPDATE deletion_requests SET status='done', name=$2, phone='', email=NULL, notes=$3, updated_at=now() WHERE id=$1", [r.id, GONE, notes || null]);
    await client.query("COMMIT");
    console.log("[deletion-requests] anonymised " + uid);
    return res.json({ ok: true });
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch (e) {}
    console.error("[deletion-requests approve]", err.message);
    return res.status(500).json({ error: "Could not delete the account: " + err.message });
  } finally {
    client.release();
  }
});

module.exports = router;
