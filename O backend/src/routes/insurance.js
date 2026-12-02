"use strict";
// Insurance & TPA desk (Step 1): insurer / TPA master list + insurance details per IPD admission.
// New tables only, no foreign keys (so startup never waits on locks held by other modules' migrations).
const express = require("express");
const { randomBytes } = require("crypto");
const { pool } = require("../db/init");
const { requireAuth } = require("../middleware/auth");
const { requireAnyPerm } = require("./permissions");
const { userIdOfAdmission } = require("../services/patient_link");

const router = express.Router();
const nid = (p) => p + randomBytes(6).toString("hex");
const desk = requireAnyPerm("insurance");
const hospitalOf = (req) =>
  req.user.role === "admin" ? (req.body?.hospitalId || req.query.hospitalId) : req.user.hospitalId;

const KINDS = ["insurer", "tpa"];
const COVERAGE = ["cashless", "reimbursement", "both"];
const SUBMIT = ["portal", "email", "other"];
const VERIFY = ["pending", "verified", "rejected"];
const PATIENT_COVERAGE = ["cashless", "reimbursement"];

const ready = pool.query(`
  CREATE TABLE IF NOT EXISTS insurers (
    id             TEXT PRIMARY KEY,
    hospital_id    TEXT NOT NULL,
    name           TEXT NOT NULL,
    kind           TEXT NOT NULL DEFAULT 'insurer',
    coverage_type  TEXT NOT NULL DEFAULT 'both',
    submission_method TEXT NOT NULL DEFAULT 'portal',
    contact        TEXT,
    doc_checklist  JSONB NOT NULL DEFAULT '[]',
    active         BOOLEAN NOT NULL DEFAULT true,
    created_by     TEXT,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE UNIQUE INDEX IF NOT EXISTS uq_insurers_name ON insurers(hospital_id, lower(name), kind);
  CREATE TABLE IF NOT EXISTS inward_insurance (
    inward_id        TEXT PRIMARY KEY,
    hospital_id      TEXT NOT NULL,
    insurer_id       TEXT,
    tpa_id           TEXT,
    policy_number    TEXT,
    member_id        TEXT,
    policy_holder    TEXT,
    coverage_type    TEXT NOT NULL DEFAULT 'cashless',
    policy_valid_till DATE,
    sum_insured      NUMERIC(12,2),
    verification     TEXT NOT NULL DEFAULT 'pending',
    verified_by      TEXT,
    verified_at      TIMESTAMPTZ,
    notes            TEXT,
    created_by       TEXT,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS idx_inward_ins_hosp ON inward_insurance(hospital_id);
  CREATE TABLE IF NOT EXISTS insurance_audit (
    id          TEXT PRIMARY KEY,
    hospital_id TEXT NOT NULL,
    inward_id   TEXT,
    insurer_id  TEXT,
    action      TEXT NOT NULL,
    detail      JSONB,
    by_user     TEXT,
    by_role     TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS idx_ins_audit_hosp ON insurance_audit(hospital_id, created_at DESC);
`).catch((e) => console.warn("[insurance] migration:", e.message));

const who = (req) => ({ by: String(req.user.name || req.user.id || req.user.frontOfficeStaffId || "").slice(0, 120), role: req.user.role });
async function audit(hid, req, action, detail, inwardId, insurerId) {
  try {
    const w = who(req);
    await pool.query(
      "INSERT INTO insurance_audit (id, hospital_id, inward_id, insurer_id, action, detail, by_user, by_role) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
      [nid("ia_"), hid, inwardId || null, insurerId || null, action, JSON.stringify(detail || {}), w.by, w.role]);
  } catch (e) { console.warn("[insurance] audit:", e.message); }
}
const txt = (v, max) => { const s = String(v == null ? "" : v).trim(); return s ? s.slice(0, max) : null; };

// ---- insurers / TPAs ----
router.get("/insurers", requireAuth, desk, async (req, res) => {
  try {
    await ready;
    const hid = hospitalOf(req);
    if (!hid) return res.status(400).json({ error: "hospitalId required" });
    const { rows } = await pool.query(
      "SELECT id, name, kind, coverage_type, submission_method, contact, doc_checklist, active, updated_at FROM insurers WHERE hospital_id=$1 ORDER BY active DESC, lower(name)", [hid]);
    res.set("Cache-Control", "no-store");
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

function readInsurer(b) {
  const name = txt(b.name, 120);
  if (!name) return { error: "Enter the insurer or TPA name" };
  const kind = KINDS.includes(b.kind) ? b.kind : "insurer";
  const coverage = COVERAGE.includes(b.coverageType) ? b.coverageType : "both";
  const submit = SUBMIT.includes(b.submissionMethod) ? b.submissionMethod : "portal";
  const list = (Array.isArray(b.docChecklist) ? b.docChecklist : []).map((x) => txt(x, 160)).filter(Boolean).slice(0, 40);
  return { v: { name, kind, coverage, submit, contact: txt(b.contact, 400), list, active: b.active !== false } };
}

router.post("/insurers", requireAuth, desk, async (req, res) => {
  try {
    await ready;
    const hid = hospitalOf(req);
    if (!hid) return res.status(400).json({ error: "hospitalId required" });
    const r = readInsurer(req.body || {});
    if (r.error) return res.status(400).json({ error: r.error });
    const v = r.v, id = nid("ins_");
    try {
      await pool.query(
        "INSERT INTO insurers (id, hospital_id, name, kind, coverage_type, submission_method, contact, doc_checklist, active, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
        [id, hid, v.name, v.kind, v.coverage, v.submit, v.contact, JSON.stringify(v.list), v.active, who(req).by]);
    } catch (e) {
      if (e.code === "23505") return res.status(409).json({ error: v.name + " is already in the list" });
      throw e;
    }
    await audit(hid, req, "insurer_created", { name: v.name, kind: v.kind }, null, id);
    res.status(201).json({ id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.patch("/insurers/:id", requireAuth, desk, async (req, res) => {
  try {
    await ready;
    const hid = hospitalOf(req);
    if (!hid) return res.status(400).json({ error: "hospitalId required" });
    const cur = (await pool.query("SELECT * FROM insurers WHERE id=$1 AND hospital_id=$2", [req.params.id, hid])).rows[0];
    if (!cur) return res.status(404).json({ error: "Not found" });
    const b = req.body || {};
    const r = readInsurer({
      name: b.name !== undefined ? b.name : cur.name, kind: b.kind !== undefined ? b.kind : cur.kind,
      coverageType: b.coverageType !== undefined ? b.coverageType : cur.coverage_type,
      submissionMethod: b.submissionMethod !== undefined ? b.submissionMethod : cur.submission_method,
      contact: b.contact !== undefined ? b.contact : cur.contact,
      docChecklist: b.docChecklist !== undefined ? b.docChecklist : cur.doc_checklist,
      active: b.active !== undefined ? b.active : cur.active,
    });
    if (r.error) return res.status(400).json({ error: r.error });
    const v = r.v;
    try {
      await pool.query(
        "UPDATE insurers SET name=$3, kind=$4, coverage_type=$5, submission_method=$6, contact=$7, doc_checklist=$8, active=$9, updated_at=now() WHERE id=$1 AND hospital_id=$2",
        [cur.id, hid, v.name, v.kind, v.coverage, v.submit, v.contact, JSON.stringify(v.list), v.active]);
    } catch (e) {
      if (e.code === "23505") return res.status(409).json({ error: v.name + " is already in the list" });
      throw e;
    }
    await audit(hid, req, v.active !== cur.active ? (v.active ? "insurer_activated" : "insurer_deactivated") : "insurer_updated",
      { name: v.name, before: { name: cur.name, kind: cur.kind, active: cur.active } }, null, cur.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---- standard India insurer / TPA list, added once per hospital ----
const STD_INSURERS = [
  "HDFC ERGO", "ICICI Lombard", "Bajaj General Insurance", "TATA AIG", "IFFCO Tokio",
  "Go Digit", "Acko", "Navi General Insurance", "Universal Sompo", "Cholamandalam MS",
  "SBI General", "Liberty General Insurance", "Magma General Insurance",
  "IndusInd General (formerly Reliance General)", "Royal Sundaram", "Shriram General Insurance",
  "Zurich Kotak", "Generali Central (formerly Future Generali)", "Zuno General Insurance",
  "New India Assurance", "United India Insurance", "The Oriental Insurance", "National Insurance",
  "Star Health and Allied Insurance", "Care Health Insurance", "Niva Bupa Health Insurance",
  "Aditya Birla Health Insurance", "ManipalCigna Health Insurance", "Galaxy Health Insurance",
  "Narayana Health Insurance", "Prudential HCL Health Insurance",
  "Ayushman Bharat PM-JAY", "CMCHIS (Tamil Nadu)", "CGHS", "ECHS", "ESIC",
];
const STD_TPAS = [
  "Medi Assist TPA", "MDIndia Health TPA", "Paramount Health Services TPA", "Health India TPA",
  "Family Health Plan (FHPL) TPA", "Vidal Health TPA", "Heritage Health TPA", "Good Health TPA",
  "Health Assist TPA (formerly Safeway)", "Health Insurance TPA of India", "Ericson TPA",
  "Vipul MedCorp TPA", "East West Assist TPA", "Genins India TPA", "Park Mediclaim TPA",
  "Rothshield TPA", "Medsave TPA", "AKNA Health TPA",
];

router.post("/insurers/seed", requireAuth, desk, async (req, res) => {
  try {
    await ready;
    const hid = hospitalOf(req);
    if (!hid) return res.status(400).json({ error: "hospitalId required" });
    const done = (await pool.query("SELECT 1 FROM insurance_audit WHERE hospital_id=$1 AND action='insurers_seeded' LIMIT 1", [hid])).rows[0];
    if (done) return res.json({ seeded: false });
    const by = who(req).by;
    const all = STD_INSURERS.map((n) => [n, "insurer"]).concat(STD_TPAS.map((n) => [n, "tpa"]));
    const r = await pool.query(
      "INSERT INTO insurers (id, hospital_id, name, kind, created_by) SELECT u.id, $1, u.name, u.kind, $2 FROM unnest($3::text[], $4::text[], $5::text[]) AS u(id, name, kind) ON CONFLICT DO NOTHING",
      [hid, by, all.map(() => nid("ins_")), all.map((x) => x[0]), all.map((x) => x[1])]);
    const added = r.rowCount;
    await audit(hid, req, "insurers_seeded", { added });
    res.json({ seeded: true, added });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---- admissions with their insurance summary ----
router.get("/admissions", requireAuth, desk, async (req, res) => {
  try {
    await ready;
    const hid = hospitalOf(req);
    if (!hid) return res.status(400).json({ error: "hospitalId required" });
    const st = ["admitted", "discharged"].includes(req.query.status) ? req.query.status : null;
    const { rows } = await pool.query(
      `SELECT ip.id, ip.patient_name, ip.phone, ip.age, ip.gender, ip.ward, ip.bed_number, ip.status, ip.admitted_at, ip.discharged_at,
              ip.diagnosis, ip.admitting_doctor_name,
              (SELECT u.uhid FROM users u WHERE u.id = ip.patient_user_id) AS uhid,
              ii.policy_number, ii.member_id, ii.coverage_type, ii.verification,
              i1.name AS insurer_name, i2.name AS tpa_name,
              (ii.inward_id IS NOT NULL) AS insured
         FROM inward_patients ip
         LEFT JOIN inward_insurance ii ON ii.inward_id = ip.id
         LEFT JOIN insurers i1 ON i1.id = ii.insurer_id
         LEFT JOIN insurers i2 ON i2.id = ii.tpa_id
        WHERE ip.hospital_id = $1 AND ($2::text IS NULL OR ip.status = $2)
        ORDER BY ip.admitted_at DESC LIMIT 500`, [hid, st]);
    res.set("Cache-Control", "no-store");
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Desk only: the policy details the patient saved in their own login, for the patient linked to this admission.
// Read-only. The desk form shows it as a pre-fill; nothing is saved until the desk clicks Save.
router.get("/inward/:id/patient-policy", requireAuth, desk, async (req, res) => {
  try {
    const uid = await userIdOfAdmission(pool, req.params.id, hospitalOf(req));
    if (!uid) return res.json({ found: false });
    const { rows } = await pool.query(
      `SELECT insurer_name, policy_number, member_id, policy_holder, to_char(valid_till, 'YYYY-MM-DD') AS valid_till, sum_insured
         FROM patient_insurance WHERE user_id = $1`, [uid]);
    const r = rows[0];
    if (!r) return res.json({ found: false });
    res.set("Cache-Control", "no-store");
    res.json({ found: true, insurerName: r.insurer_name || "", policyNumber: r.policy_number || "", memberId: r.member_id || "",
               policyHolder: r.policy_holder || "", validTill: r.valid_till || "", sumInsured: r.sum_insured != null ? String(Number(r.sum_insured)) : "" });
  } catch (e) { res.json({ found: false }); }
});

router.get("/inward/:id", requireAuth, desk, async (req, res) => {
  try {
    await ready;
    const hid = hospitalOf(req);
    if (!hid) return res.status(400).json({ error: "hospitalId required" });
    const adm = (await pool.query("SELECT id FROM inward_patients WHERE id=$1 AND hospital_id=$2", [req.params.id, hid])).rows[0];
    if (!adm) return res.status(404).json({ error: "Admission not found" });
    const ins = (await pool.query("SELECT * FROM inward_insurance WHERE inward_id=$1 AND hospital_id=$2", [req.params.id, hid])).rows[0] || null;
    res.set("Cache-Control", "no-store");
    res.json({ insurance: ins });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put("/inward/:id", requireAuth, desk, async (req, res) => {
  try {
    await ready;
    const hid = hospitalOf(req);
    if (!hid) return res.status(400).json({ error: "hospitalId required" });
    const adm = (await pool.query("SELECT id FROM inward_patients WHERE id=$1 AND hospital_id=$2", [req.params.id, hid])).rows[0];
    if (!adm) return res.status(404).json({ error: "Admission not found" });
    const b = req.body || {};
    const coverage = PATIENT_COVERAGE.includes(b.coverageType) ? b.coverageType : "cashless";
    const verification = VERIFY.includes(b.verification) ? b.verification : "pending";
    const insurerId = txt(b.insurerId, 60), tpaId = txt(b.tpaId, 60);
    for (const [pid, kind] of [[insurerId, "insurer"], [tpaId, "tpa"]]) {
      if (!pid) continue;
      const ok = (await pool.query("SELECT 1 FROM insurers WHERE id=$1 AND hospital_id=$2 AND kind=$3", [pid, hid, kind])).rows[0];
      if (!ok) return res.status(400).json({ error: "Choose an " + (kind === "tpa" ? "TPA" : "insurance company") + " from the list" });
    }
    const policy = txt(b.policyNumber, 80), member = txt(b.memberId, 80);
    if (!insurerId && !tpaId && !policy && !member) return res.status(400).json({ error: "Enter at least the insurer, TPA, policy number or member ID" });
    let till = txt(b.policyValidTill, 10);
    if (till && !/^\d{4}-\d{2}-\d{2}$/.test(till)) return res.status(400).json({ error: "Policy valid-till date is not valid" });
    let sum = b.sumInsured === "" || b.sumInsured == null ? null : Number(b.sumInsured);
    if (sum !== null && (!Number.isFinite(sum) || sum < 0 || sum > 1e10)) return res.status(400).json({ error: "Sum insured is not valid" });
    const prev = (await pool.query("SELECT verification FROM inward_insurance WHERE inward_id=$1", [req.params.id])).rows[0];
    const w = who(req);
    const verifiedNow = verification === "verified" && (!prev || prev.verification !== "verified");
    await pool.query(
      `INSERT INTO inward_insurance (inward_id, hospital_id, insurer_id, tpa_id, policy_number, member_id, policy_holder, coverage_type,
          policy_valid_till, sum_insured, verification, verified_by, verified_at, notes, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
       ON CONFLICT (inward_id) DO UPDATE SET insurer_id=$3, tpa_id=$4, policy_number=$5, member_id=$6, policy_holder=$7, coverage_type=$8,
          policy_valid_till=$9, sum_insured=$10, verification=$11,
          verified_by = CASE WHEN $16 THEN $12 WHEN $11 = 'verified' THEN inward_insurance.verified_by ELSE NULL END,
          verified_at = CASE WHEN $16 THEN now() WHEN $11 = 'verified' THEN inward_insurance.verified_at ELSE NULL END,
          notes=$14, updated_at=now()`,
      [req.params.id, hid, insurerId, tpaId, policy, member, txt(b.policyHolder, 120), coverage, till, sum, verification,
        verifiedNow ? w.by : null, verifiedNow ? new Date() : null, txt(b.notes, 1000), w.by, verifiedNow]);
    await audit(hid, req, prev ? "patient_insurance_updated" : "patient_insurance_added",
      { policy, member, coverage, verification, insurerId, tpaId }, req.params.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete("/inward/:id", requireAuth, desk, async (req, res) => {
  try {
    await ready;
    const hid = hospitalOf(req);
    if (!hid) return res.status(400).json({ error: "hospitalId required" });
    const r = await pool.query("DELETE FROM inward_insurance WHERE inward_id=$1 AND hospital_id=$2 RETURNING policy_number, member_id", [req.params.id, hid]);
    if (!r.rowCount) return res.status(404).json({ error: "No insurance on this admission" });
    await audit(hid, req, "patient_insurance_removed", { policy: r.rows[0].policy_number, member: r.rows[0].member_id }, req.params.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
