"use strict";
// Front office -> Insurance desk handoff.
const express = require("express");
const { randomBytes } = require("crypto");
const { pool } = require("../db/init");
const { requireAuth } = require("../middleware/auth");
const { requireAnyPerm } = require("./permissions");
const router = express.Router();
router.use(requireAuth);
const nid = () => "iref_" + randomBytes(6).toString("hex");
const hospitalOf = (req) => req.user.role === "admin" ? (req.body?.hospitalId || req.query.hospitalId) : req.user.hospitalId;
const who = (req) => ({ id: String(req.user.id || ""), name: String(req.user.name || "") });

const ready = pool.query(`
  CREATE TABLE IF NOT EXISTS insurance_referrals (
    id TEXT PRIMARY KEY, hospital_id TEXT NOT NULL, inward_id TEXT NOT NULL,
    patient_name TEXT, phone TEXT, note TEXT,
    status TEXT NOT NULL DEFAULT 'sent',
    sent_by TEXT, sent_by_name TEXT, picked_by TEXT, picked_by_name TEXT, result_note TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS idx_ins_ref_hospital ON insurance_referrals(hospital_id, status);
  CREATE INDEX IF NOT EXISTS idx_ins_ref_inward ON insurance_referrals(inward_id);
  ALTER TABLE insurance_referrals ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'front';
`).catch((e) => console.warn("[insurance_referrals] migration:", e.message));

router.post("/", requireAnyPerm("ipd", "insurance"), async (req, res) => {
  try {
    await ready;
    const hid = hospitalOf(req);
    const { inwardId, note, source } = req.body || {};
    if (!inwardId) return res.status(400).json({ error: "inwardId is required" });
    const p = (await pool.query("SELECT id, patient_name, phone FROM inward_patients WHERE id=$1 AND hospital_id=$2", [inwardId, hid])).rows[0];
    if (!p) return res.status(404).json({ error: "Patient not found" });
    const open = (await pool.query("SELECT id FROM insurance_referrals WHERE inward_id=$1 AND status IN ('sent','picked')", [inwardId])).rows[0];
    if (open) return res.status(409).json({ error: "Already sent to the Insurance Desk" });
    const u = who(req), id = nid();
    await pool.query(
      "INSERT INTO insurance_referrals (id, hospital_id, inward_id, patient_name, phone, note, sent_by, sent_by_name, source) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
      [id, hid, inwardId, p.patient_name, p.phone, note || null, u.id, u.name, source === "desk" ? "desk" : "front"]);
    res.json({ id, status: "sent" });
  } catch (e) { console.error("[ins-ref create]", e.message); res.status(500).json({ error: e.message }); }
});

router.get("/inbox", requireAnyPerm("insurance"), async (req, res) => {
  try {
    await ready;
    const st = String(req.query.status || "");
    const args = [hospitalOf(req)];
    let q = "SELECT * FROM insurance_referrals WHERE hospital_id=$1";
    if (st === "open") q += " AND status IN ('sent','picked')"; else if (st) { args.push(st); q += " AND status=$2"; }
    q += " ORDER BY created_at DESC LIMIT 200";
    res.json((await pool.query(q, args)).rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get("/by-inward/:inwardId", requireAnyPerm("ipd", "insurance"), async (req, res) => {
  try {
    await ready;
    const r = await pool.query("SELECT * FROM insurance_referrals WHERE inward_id=$1 AND hospital_id=$2 ORDER BY created_at DESC LIMIT 1", [req.params.inwardId, hospitalOf(req)]);
    res.json(r.rows[0] || null);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post("/:id/pickup", requireAnyPerm("insurance"), async (req, res) => {
  try {
    await ready;
    const u = who(req);
    const r = await pool.query("UPDATE insurance_referrals SET status='picked', picked_by=$1, picked_by_name=$2, updated_at=now() WHERE id=$3 AND hospital_id=$4 AND status='sent' RETURNING id",
      [u.id, u.name, req.params.id, hospitalOf(req)]);
    if (!r.rows[0]) return res.status(409).json({ error: "Already picked up or not found" });
    res.json({ ok: true, status: "picked" });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post("/:id/verify", requireAnyPerm("insurance"), async (req, res) => {
  try {
    await ready;
    const { result, note } = req.body || {};
    if (!["verified", "rejected"].includes(result)) return res.status(400).json({ error: "result must be verified or rejected" });
    const hid = hospitalOf(req), u = who(req);
    const r = await pool.query("UPDATE insurance_referrals SET status=$1, result_note=$2, picked_by=COALESCE(picked_by,$3), picked_by_name=COALESCE(picked_by_name,$4), updated_at=now() WHERE id=$5 AND hospital_id=$6 AND status IN ('sent','picked') RETURNING inward_id",
      [result, note || null, u.id, u.name, req.params.id, hid]);
    if (!r.rows[0]) return res.status(409).json({ error: "Already closed or not found" });
    await pool.query("UPDATE inward_insurance SET verification=$1 WHERE inward_id=$2 AND hospital_id=$3", [result, r.rows[0].inward_id, hid]).catch(() => {});
    res.json({ ok: true, status: result });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;