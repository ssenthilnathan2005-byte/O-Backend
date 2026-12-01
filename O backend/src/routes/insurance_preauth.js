"use strict";
// Insurance & TPA desk (Step 2): pre-authorisation requests, insurer responses (approve / query / reject),
// enhancement requests and a full event timeline. New tables only, no foreign keys.
const express = require("express");
const { randomBytes } = require("crypto");
const { pool } = require("../db/init");
const { requireAuth } = require("../middleware/auth");
const { requireAnyPerm } = require("./permissions");

const router = express.Router();
const nid = (p) => p + randomBytes(6).toString("hex");
const desk = requireAnyPerm("insurance");
const hospitalOf = (req) =>
  req.user.role === "admin" ? (req.body?.hospitalId || req.query.hospitalId) : req.user.hospitalId;
const who = (req) => ({ by: String(req.user.name || req.user.id || "").slice(0, 120), role: req.user.role });
const txt = (v, max) => { const s = String(v == null ? "" : v).trim(); return s ? s.slice(0, max) : null; };
const money = (v) => {
  if (v === "" || v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= 1e9 ? Math.round(n * 100) / 100 : NaN;
};

const GROUPS = { open: ["draft", "submitted", "query"], approved: ["approved", "partially_approved"], closed: ["rejected", "cancelled"] };

const ready = pool.query(`
  CREATE TABLE IF NOT EXISTS preauth_requests (
    id                 TEXT PRIMARY KEY,
    hospital_id        TEXT NOT NULL,
    inward_id          TEXT NOT NULL,
    parent_id          TEXT,
    kind               TEXT NOT NULL DEFAULT 'initial',
    status             TEXT NOT NULL DEFAULT 'draft',
    diagnosis          TEXT,
    proposed_treatment TEXT,
    expected_stay_days INTEGER,
    doctor_name        TEXT,
    clinical_notes     TEXT,
    requested_amount   NUMERIC(12,2) NOT NULL DEFAULT 0,
    approved_amount    NUMERIC(12,2),
    approval_ref       TEXT,
    decision_note      TEXT,
    submitted_at       TIMESTAMPTZ,
    decided_at         TIMESTAMPTZ,
    created_by         TEXT,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS idx_preauth_hosp_status ON preauth_requests(hospital_id, status);
  CREATE INDEX IF NOT EXISTS idx_preauth_inward ON preauth_requests(inward_id);
  CREATE TABLE IF NOT EXISTS preauth_events (
    id          TEXT PRIMARY KEY,
    preauth_id  TEXT NOT NULL,
    hospital_id TEXT NOT NULL,
    kind        TEXT NOT NULL,
    amount      NUMERIC(12,2),
    note        TEXT,
    by_user     TEXT,
    by_role     TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS idx_preauth_events ON preauth_events(preauth_id, created_at);
`).catch((e) => console.warn("[insurance_preauth] migration:", e.message));

async function event(hid, req, preauthId, kind, amount, note) {
  try {
    const w = who(req);
    await pool.query(
      "INSERT INTO preauth_events (id, preauth_id, hospital_id, kind, amount, note, by_user, by_role) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
      [nid("pe_"), preauthId, hid, kind, amount == null ? null : amount, note || null, w.by, w.role]);
  } catch (e) { console.warn("[insurance_preauth] event:", e.message); }
}

const SELECT_ROW = `
  SELECT pr.*, ip.patient_name, ip.ward, ip.bed_number, ip.status AS admission_status,
         (SELECT u.uhid FROM users u WHERE u.id = ip.patient_user_id) AS uhid,
         i1.name AS insurer_name, i2.name AS tpa_name, ii.policy_number, ii.member_id,
         COALESCE((SELECT SUM(e.approved_amount) FROM preauth_requests e
                    WHERE e.parent_id = pr.id AND e.status IN ('approved','partially_approved')), 0) AS enhancement_approved
    FROM preauth_requests pr
    JOIN inward_patients ip ON ip.id = pr.inward_id
    LEFT JOIN inward_insurance ii ON ii.inward_id = pr.inward_id
    LEFT JOIN insurers i1 ON i1.id = ii.insurer_id
    LEFT JOIN insurers i2 ON i2.id = ii.tpa_id`;

async function admission(hid, inwardId) {
  return (await pool.query("SELECT id, patient_name, admitting_doctor_name, diagnosis FROM inward_patients WHERE id=$1 AND hospital_id=$2", [inwardId, hid])).rows[0];
}

// Prefill for a new request: clinical info from the admission, bill so far, and the insurance on file.
router.get("/preauth/context/:inwardId", requireAuth, desk, async (req, res) => {
  try {
    await ready;
    const hid = hospitalOf(req);
    if (!hid) return res.status(400).json({ error: "hospitalId required" });
    const { rows } = await pool.query(
      `SELECT ip.patient_name, ip.admitting_doctor_name AS doctor_name, ip.diagnosis, ip.admitted_at, ip.ward, ip.bed_number,
              COALESCE((SELECT SUM(b.amount) FROM ipd_bill_items b WHERE b.inward_id = ip.id), 0) AS bill_so_far,
              (ii.inward_id IS NOT NULL) AS insured, i1.name AS insurer_name, i2.name AS tpa_name, ii.policy_number
         FROM inward_patients ip
         LEFT JOIN inward_insurance ii ON ii.inward_id = ip.id
         LEFT JOIN insurers i1 ON i1.id = ii.insurer_id
         LEFT JOIN insurers i2 ON i2.id = ii.tpa_id
        WHERE ip.id = $1 AND ip.hospital_id = $2`, [req.params.inwardId, hid]);
    if (!rows[0]) return res.status(404).json({ error: "Admission not found" });
    res.set("Cache-Control", "no-store");
    res.json({ ...rows[0], bill_so_far: Number(rows[0].bill_so_far) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get("/preauth", requireAuth, desk, async (req, res) => {
  try {
    await ready;
    const hid = hospitalOf(req);
    if (!hid) return res.status(400).json({ error: "hospitalId required" });
    const statuses = GROUPS[req.query.group] || null;
      const grp = GROUPS[req.query.group] ? req.query.group : null;
      const SETTLED = "EXISTS (SELECT 1 FROM insurance_claims sc WHERE sc.inward_id = pr.inward_id AND sc.status = 'settled')";
      const cond = grp === "closed" ? "(pr.status = ANY($2) OR (pr.status IN ('approved','partially_approved') AND " + SETTLED + "))" : "($2::text[] IS NULL OR pr.status = ANY($2))";
      const extra = grp === "approved" ? " AND NOT " + SETTLED : "";
    const inwardId = txt(req.query.inwardId, 80);
    const { rows } = await pool.query(
      SELECT_ROW + ` WHERE pr.hospital_id = $1 AND ${cond}${extra} AND ($3::text IS NULL OR pr.inward_id = $3)
                    ORDER BY pr.updated_at DESC LIMIT 500`, [hid, statuses, inwardId]);
    res.set("Cache-Control", "no-store");
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

function readFields(b, cur) {
  const pick = (k, dflt) => (b[k] !== undefined ? b[k] : dflt);
  const amount = money(pick("estimatedAmount", cur ? cur.requested_amount : 0));
  if (Number.isNaN(amount)) return { error: "Estimated amount is not valid" };
  let days = pick("expectedStayDays", cur ? cur.expected_stay_days : null);
  days = days === "" || days == null ? null : Math.round(Number(days));
  if (days !== null && (!Number.isFinite(days) || days < 0 || days > 365)) return { error: "Expected stay (days) is not valid" };
  return {
    v: {
      diagnosis: txt(pick("diagnosis", cur && cur.diagnosis), 500),
      treatment: txt(pick("proposedTreatment", cur && cur.proposed_treatment), 800),
      doctor: txt(pick("doctorName", cur && cur.doctor_name), 120),
      notes: txt(pick("clinicalNotes", cur && cur.clinical_notes), 2000),
      days, amount: amount == null ? 0 : amount,
    },
  };
}

router.post("/preauth", requireAuth, desk, async (req, res) => {
  try {
    await ready;
    const hid = hospitalOf(req);
    if (!hid) return res.status(400).json({ error: "hospitalId required" });
    const b = req.body || {};
    const inwardId = txt(b.inwardId, 80);
    if (!inwardId || !(await admission(hid, inwardId))) return res.status(404).json({ error: "Admission not found" });
    const ins = (await pool.query("SELECT 1 FROM inward_insurance WHERE inward_id=$1 AND hospital_id=$2", [inwardId, hid])).rows[0];
    if (!ins) return res.status(400).json({ error: "Add the patient's insurance details first" });
    const open = (await pool.query("SELECT id FROM preauth_requests WHERE inward_id=$1 AND kind='initial' AND status IN ('draft','submitted','query')", [inwardId])).rows[0];
    if (open) return res.status(409).json({ error: "This admission already has an open pre-authorisation" });
    const r = readFields(b, null);
    if (r.error) return res.status(400).json({ error: r.error });
    const v = r.v, id = nid("pa_");
    await pool.query(
      `INSERT INTO preauth_requests (id, hospital_id, inward_id, kind, status, diagnosis, proposed_treatment, expected_stay_days, doctor_name, clinical_notes, requested_amount, created_by)
       VALUES ($1,$2,$3,'initial','draft',$4,$5,$6,$7,$8,$9,$10)`,
      [id, hid, inwardId, v.diagnosis, v.treatment, v.days, v.doctor, v.notes, v.amount, who(req).by]);
    await event(hid, req, id, "created", v.amount, null);
    res.status(201).json({ id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get("/preauth/:id", requireAuth, desk, async (req, res) => {
  try {
    await ready;
    const hid = hospitalOf(req);
    if (!hid) return res.status(400).json({ error: "hospitalId required" });
    const row = (await pool.query(SELECT_ROW + " WHERE pr.id = $1 AND pr.hospital_id = $2", [req.params.id, hid])).rows[0];
    if (!row) return res.status(404).json({ error: "Not found" });
    const events = (await pool.query("SELECT id, kind, amount, note, by_user, by_role, created_at FROM preauth_events WHERE preauth_id=$1 ORDER BY created_at ASC", [row.id])).rows;
    res.set("Cache-Control", "no-store");
    res.json({ request: row, events });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.patch("/preauth/:id", requireAuth, desk, async (req, res) => {
  try {
    await ready;
    const hid = hospitalOf(req);
    if (!hid) return res.status(400).json({ error: "hospitalId required" });
    const cur = (await pool.query("SELECT * FROM preauth_requests WHERE id=$1 AND hospital_id=$2", [req.params.id, hid])).rows[0];
    if (!cur) return res.status(404).json({ error: "Not found" });
    const r = readFields(req.body || {}, cur);
    if (r.error) return res.status(400).json({ error: r.error });
    const v = r.v;
    const u = await pool.query(
      `UPDATE preauth_requests SET diagnosis=$3, proposed_treatment=$4, expected_stay_days=$5, doctor_name=$6, clinical_notes=$7, requested_amount=$8, updated_at=now()
        WHERE id=$1 AND hospital_id=$2 AND status IN ('draft','query') RETURNING id`,
      [cur.id, hid, v.diagnosis, v.treatment, v.days, v.doctor, v.notes, v.amount]);
    if (!u.rowCount) return res.status(409).json({ error: "This request can no longer be edited. Refresh the page." });
    await event(hid, req, cur.id, "edited", v.amount, null);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

const ACTIONS = {
  submit: { from: ["draft"], to: "submitted", ev: "submitted" },
  query: { from: ["submitted"], to: "query", ev: "query", needNote: "Enter what the insurer or TPA asked for" },
  reply: { from: ["query"], to: "submitted", ev: "query_reply", needNote: "Enter your reply to the insurer or TPA" },
  approve: { from: ["submitted", "query"] },
  reject: { from: ["submitted", "query"], to: "rejected", ev: "rejected", needNote: "Enter the rejection reason" },
  cancel: { from: ["draft", "submitted", "query"], to: "cancelled", ev: "cancelled" },
};

router.post("/preauth/:id/action", requireAuth, desk, async (req, res) => {
  try {
    await ready;
    const hid = hospitalOf(req);
    if (!hid) return res.status(400).json({ error: "hospitalId required" });
    const b = req.body || {};
    const action = String(b.action || "");
    const a = Object.prototype.hasOwnProperty.call(ACTIONS, action) ? ACTIONS[action] : null;
    if (!a) return res.status(400).json({ error: "Unknown action" });
    const cur = (await pool.query("SELECT * FROM preauth_requests WHERE id=$1 AND hospital_id=$2", [req.params.id, hid])).rows[0];
    if (!cur) return res.status(404).json({ error: "Not found" });
    if (!a.from.includes(cur.status)) return res.status(409).json({ error: "This request is already " + cur.status.replace("_", " ") + ". Refresh the page." });
    const note = txt(b.note, 1000);
    if (a.needNote && !note) return res.status(400).json({ error: a.needNote });

    let to = a.to, evKind = a.ev, amount = null;
    const sets = ["status=$3", "updated_at=now()"], vals = [cur.id, hid, null, a.from];
    if (action === "submit") {
      if (!cur.diagnosis || !cur.proposed_treatment) return res.status(400).json({ error: "Enter the diagnosis and proposed treatment before submitting" });
      if (!(Number(cur.requested_amount) > 0)) return res.status(400).json({ error: "Enter the estimated amount before submitting" });
      const ins = (await pool.query("SELECT 1 FROM inward_insurance WHERE inward_id=$1 AND hospital_id=$2", [cur.inward_id, hid])).rows[0];
      if (!ins) return res.status(400).json({ error: "This admission has no insurance details" });
      sets.push("submitted_at=now()");
    }
    if (action === "approve") {
      amount = money(b.amount);
      if (amount == null || Number.isNaN(amount) || amount <= 0) return res.status(400).json({ error: "Enter the approved amount" });
      to = amount >= Number(cur.requested_amount) ? "approved" : "partially_approved";
      evKind = to;
      const ref = txt(b.ref, 80);
      vals.push(amount, ref, note);
      sets.push("approved_amount=$" + (vals.length - 2), "approval_ref=$" + (vals.length - 1), "decision_note=$" + vals.length, "decided_at=now()");
    }
    if (action === "reject") { vals.push(note); sets.push("decision_note=$" + vals.length, "decided_at=now()"); }
    vals[2] = to;
    const u = await pool.query("UPDATE preauth_requests SET " + sets.join(", ") + " WHERE id=$1 AND hospital_id=$2 AND status = ANY($4) RETURNING id", vals);
    if (!u.rowCount) return res.status(409).json({ error: "This request just changed. Refresh the page." });
    await event(hid, req, cur.id, evKind, amount, note);
    res.json({ ok: true, status: to });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Extra amount asked after an approval (longer stay, complication, added procedure).
router.post("/preauth/:id/enhancement", requireAuth, desk, async (req, res) => {
  try {
    await ready;
    const hid = hospitalOf(req);
    if (!hid) return res.status(400).json({ error: "hospitalId required" });
    const parent = (await pool.query("SELECT * FROM preauth_requests WHERE id=$1 AND hospital_id=$2", [req.params.id, hid])).rows[0];
    if (!parent) return res.status(404).json({ error: "Not found" });
    if (parent.kind !== "initial" || !["approved", "partially_approved"].includes(parent.status))
      return res.status(409).json({ error: "An enhancement can only be requested on an approved pre-authorisation" });
    const open = (await pool.query("SELECT id FROM preauth_requests WHERE parent_id=$1 AND status IN ('draft','submitted','query')", [parent.id])).rows[0];
    if (open) return res.status(409).json({ error: "An enhancement request is already open for this pre-authorisation" });
    const b = req.body || {};
    const amount = money(b.amount);
    if (amount == null || Number.isNaN(amount) || amount <= 0) return res.status(400).json({ error: "Enter the additional amount needed" });
    const reason = txt(b.reason, 2000);
    if (!reason) return res.status(400).json({ error: "Enter the reason for the enhancement" });
    const id = nid("pa_");
    await pool.query(
      `INSERT INTO preauth_requests (id, hospital_id, inward_id, parent_id, kind, status, diagnosis, proposed_treatment, doctor_name, clinical_notes, requested_amount, created_by)
       VALUES ($1,$2,$3,$4,'enhancement','draft',$5,$6,$7,$8,$9,$10)`,
      [id, hid, parent.inward_id, parent.id, parent.diagnosis, parent.proposed_treatment, parent.doctor_name, reason, amount, who(req).by]);
    await event(hid, req, id, "created", amount, "Enhancement request");
    await event(hid, req, parent.id, "enhancement_requested", amount, reason);
    res.status(201).json({ id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
