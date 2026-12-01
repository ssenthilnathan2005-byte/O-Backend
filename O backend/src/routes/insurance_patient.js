"use strict";
// Patient-facing insurance: the patient's saved policy details, and a read-only insurance status for the
// patient's OWN admissions. Hospital-only data (rejection reasons, notes, claim numbers) is never returned.
const express = require("express");
const { pool } = require("../db/init");
const { requireAuth } = require("../middleware/auth");
const { insuranceSummary } = require("../services/insurance_bill_summary");
const { staysOfUser } = require("../services/patient_link");

const router = express.Router();
const patientOnly = (req, res, next) =>
  req.user && req.user.role === "patient" ? next() : res.status(403).json({ error: "Forbidden" });
const txt = (v, max) => { const s = String(v == null ? "" : v).trim(); return s ? s.slice(0, max) : null; };

pool.query(`
  CREATE TABLE IF NOT EXISTS patient_insurance (
    user_id       TEXT PRIMARY KEY,
    insurer_name  TEXT,
    policy_number TEXT,
    member_id     TEXT,
    policy_holder TEXT,
    valid_till    DATE,
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
  );
`).then(() => pool.query("ALTER TABLE patient_insurance ADD COLUMN IF NOT EXISTS sum_insured NUMERIC(14,2)")).catch((e) => console.warn("[patient_insurance] migration:", e.message));

// GET /patient-insurance/mine
router.get("/mine", requireAuth, patientOnly, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT insurer_name, policy_number, member_id, policy_holder, to_char(valid_till, 'YYYY-MM-DD') AS valid_till, sum_insured
         FROM patient_insurance WHERE user_id = $1`, [req.user.id]);
    const r = rows[0];
    res.set("Cache-Control", "no-store");
    res.json(r ? { insurerName: r.insurer_name || "", policyNumber: r.policy_number || "", memberId: r.member_id || "",
                   policyHolder: r.policy_holder || "", validTill: r.valid_till || "", sumInsured: r.sum_insured != null ? String(Number(r.sum_insured)) : "" } : null);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /patient-insurance/mine  (save or replace)
router.post("/mine", requireAuth, patientOnly, async (req, res) => {
  try {
    const b = req.body || {};
    const insurer = txt(b.insurerName, 120), policy = txt(b.policyNumber, 60), member = txt(b.memberId, 60);
    const holder = txt(b.policyHolder, 120);
    const sumRaw = String(b.sumInsured == null ? "" : b.sumInsured).replace(/[^0-9.]/g, "");
    const sum = sumRaw && Number.isFinite(Number(sumRaw)) ? Math.min(Number(sumRaw), 100000000000) : null;
    let valid = txt(b.validTill, 10);
    if (valid && !/^\d{4}-\d{2}-\d{2}$/.test(valid)) return res.status(400).json({ error: "Enter the valid-till date as a proper date" });
    if (!insurer && !policy) return res.status(400).json({ error: "Enter the insurance company or the policy number" });
    await pool.query(
      `INSERT INTO patient_insurance (user_id, insurer_name, policy_number, member_id, policy_holder, valid_till, sum_insured, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7, now())
       ON CONFLICT (user_id) DO UPDATE SET insurer_name=$2, policy_number=$3, member_id=$4, policy_holder=$5, valid_till=$6, sum_insured=$7, updated_at=now()`,
      [req.user.id, insurer, policy, member, holder, valid, sum]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /patient-insurance/mine
router.delete("/mine", requireAuth, patientOnly, async (req, res) => {
  try {
    await pool.query("DELETE FROM patient_insurance WHERE user_id = $1", [req.user.id]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

const PRE_ORDER = ["approved", "partially_approved", "query", "submitted", "draft", "rejected"];

// GET /patient-insurance/stays - insurance status + split for each of the patient's own admissions
router.get("/stays", requireAuth, patientOnly, async (req, res) => {
  try {
    const stays = await staysOfUser(pool, req.user.id);
    const { billStatus } = require("./ipd_billing");
    const out = [];
    for (const s of stays) {
      let b = null;
      try { b = await billStatus(pool, s.id, s.hospital_id); } catch (_) { b = null; }
      if (!b) continue;
      const sum = await insuranceSummary(pool, s.id, s.hospital_id, { total: b.total, paid: b.paid, receivable: b.insuranceReceivable });
      if (!sum) continue;
      let preStatus = null;
      try {
        const { rows } = await pool.query(
          "SELECT status FROM preauth_requests WHERE inward_id = $1 AND hospital_id = $2 AND status <> 'cancelled'", [s.id, s.hospital_id]);
        const have = rows.map((r) => r.status);
        preStatus = PRE_ORDER.find((x) => have.includes(x)) || null;
      } catch (_) { preStatus = null; }
      out.push({
        inwardId: s.id, hasInsurance: true, coverageType: sum.coverageType, insurer: sum.insurer,
        preauthStatus: preStatus, claimStatus: sum.claimStatus, approvedAmount: sum.approvedAmount,
        coverage: sum.coverage, insurancePaid: sum.insurancePaid, receivable: sum.receivable,
        patientShare: sum.patientShare, patientPayable: sum.patientPayable, total: Number(b.total) || 0,
      });
    }
    res.set("Cache-Control", "no-store");
    res.json(out);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;