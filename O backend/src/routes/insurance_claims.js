"use strict";
// Insurance & TPA desk (Step 3): final claim, document checklist and settlement.
// New tables only, no foreign keys. A settlement posts ONE ipd_payments row (mode "insurance") in the same
// transaction as the claim update, so the bill's Remaining Balance and the dashboard Insurance figure stay in step.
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
const who = (req) => ({ by: String(req.user.name || req.user.id || req.user.frontOfficeStaffId || "").slice(0, 120), role: req.user.role });
const isAdmin = (req) => req.user.role === "hospital_admin" || req.user.role === "admin";
const txt = (v, max) => { const s = String(v == null ? "" : v).trim(); return s ? s.slice(0, max) : null; };
const money = (v) => {
  if (v === "" || v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= 1e9 ? Math.round(n * 100) / 100 : NaN;
};
const todayIST = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);

const GROUPS = {
  open: ["draft", "submitted", "query"],
  approved: ["approved"],
  settled: ["settled"],
  closed: ["rejected", "cancelled"],
};
const OPEN_STATUSES = ["draft", "submitted", "query", "approved"];
const DEFAULT_CHECKLIST = ["Claim form", "Patient ID proof", "Insurance card copy", "Final bill", "Discharge summary", "Investigation reports"];

const ready = pool.query(`
  CREATE TABLE IF NOT EXISTS insurance_claims (
    id              TEXT PRIMARY KEY,
    hospital_id     TEXT NOT NULL,
    inward_id       TEXT NOT NULL,
    status          TEXT NOT NULL DEFAULT 'draft',
    claim_amount    NUMERIC(12,2) NOT NULL DEFAULT 0,
    approved_amount NUMERIC(12,2),
    settled_amount  NUMERIC(12,2),
    claim_ref       TEXT,
    approval_ref    TEXT,
    settlement_ref  TEXT,
    settled_on      DATE,
    payment_id      TEXT,
    decision_note   TEXT,
    notes           TEXT,
    submitted_at    TIMESTAMPTZ,
    decided_at      TIMESTAMPTZ,
    settled_at      TIMESTAMPTZ,
    created_by      TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS idx_claims_hosp_status ON insurance_claims(hospital_id, status);
  CREATE INDEX IF NOT EXISTS idx_claims_inward ON insurance_claims(inward_id);
  CREATE UNIQUE INDEX IF NOT EXISTS uq_claims_one_open ON insurance_claims(inward_id) WHERE status IN ('draft','submitted','query','approved');
  CREATE TABLE IF NOT EXISTS claim_documents (
    id          TEXT PRIMARY KEY,
    claim_id    TEXT NOT NULL,
    hospital_id TEXT NOT NULL,
    label       TEXT NOT NULL,
    done        BOOLEAN NOT NULL DEFAULT false,
    done_by     TEXT,
    done_at     TIMESTAMPTZ,
    sort        INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_claim_docs ON claim_documents(claim_id, sort);
  CREATE TABLE IF NOT EXISTS claim_events (
    id          TEXT PRIMARY KEY,
    claim_id    TEXT NOT NULL,
    hospital_id TEXT NOT NULL,
    kind        TEXT NOT NULL,
    amount      NUMERIC(12,2),
    note        TEXT,
    by_user     TEXT,
    by_role     TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS idx_claim_events ON claim_events(claim_id, created_at);
`).catch((e) => console.warn("[insurance_claims] migration:", e.message));

async function event(db, hid, req, claimId, kind, amount, note) {
  try {
    const w = who(req);
    await db.query(
      "INSERT INTO claim_events (id, claim_id, hospital_id, kind, amount, note, by_user, by_role) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
      [nid("ce_"), claimId, hid, kind, amount == null ? null : amount, note || null, w.by, w.role]);
  } catch (e) { console.warn("[insurance_claims] event:", e.message); }
}

const SELECT_ROW = `
  SELECT c.*, ip.patient_name, ip.ward, ip.bed_number, ip.status AS admission_status, ip.discharged_at,
         (SELECT u.uhid FROM users u WHERE u.id = ip.patient_user_id) AS uhid,
         i1.name AS insurer_name, i2.name AS tpa_name, ii.policy_number, ii.member_id, ii.coverage_type,
         (SELECT COUNT(*)::int FROM claim_documents d WHERE d.claim_id = c.id) AS docs_total,
         (SELECT COUNT(*)::int FROM claim_documents d WHERE d.claim_id = c.id AND d.done) AS docs_done,
         (c.payment_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ipd_payments p WHERE p.id = c.payment_id)) AS payment_missing
    FROM insurance_claims c
    JOIN inward_patients ip ON ip.id = c.inward_id
    LEFT JOIN inward_insurance ii ON ii.inward_id = c.inward_id
    LEFT JOIN insurers i1 ON i1.id = ii.insurer_id
    LEFT JOIN insurers i2 ON i2.id = ii.tpa_id`;

// The bill as the billing module sees it (total, paid so far, balance).
async function billOf(db, inwardId, hid) {
  try {
    const b = await require("./ipd_billing").billStatus(db, inwardId, hid);
    return b ? { total: Number(b.total) || 0, paid: Number(b.paid) || 0, balance: (Number(b.balance) || 0) + (Number(b.insuranceReceivable) || 0), receivable: Number(b.insuranceReceivable) || 0 } : null;
  } catch (e) { return null; }
}

// ---- history: patients who have availed insurance ----
const num = (v) => Number(v) || 0;

router.get("/history", requireAuth, desk, async (req, res) => {
  try {
    await ready;
    const hid = hospitalOf(req);
    if (!hid) return res.status(400).json({ error: "hospitalId required" });
    const { rows } = await pool.query(
      `SELECT ip.id AS inward_id, ip.patient_name, ip.ward, ip.bed_number, ip.status AS admission_status, ip.admitted_at, ip.discharged_at,
              (SELECT u.uhid FROM users u WHERE u.id = ip.patient_user_id) AS uhid,
              i1.name AS insurer_name, i2.name AS tpa_name, ii.policy_number,
              COALESCE((SELECT SUM(p.approved_amount) FROM preauth_requests p WHERE p.inward_id = ip.id AND p.status IN ('approved','partially_approved')), 0) AS preauth_approved,
              COALESCE((SELECT SUM(c.claim_amount) FROM insurance_claims c WHERE c.inward_id = ip.id AND c.status IN ('submitted','query','approved','settled')), 0) AS claimed,
              COALESCE((SELECT SUM(c.approved_amount) FROM insurance_claims c WHERE c.inward_id = ip.id AND c.status IN ('approved','settled')), 0) AS claim_approved,
              COALESCE((SELECT SUM(c.settled_amount) FROM insurance_claims c WHERE c.inward_id = ip.id AND c.status = 'settled'), 0) AS received,
              (SELECT c.status FROM insurance_claims c WHERE c.inward_id = ip.id ORDER BY c.updated_at DESC LIMIT 1) AS claim_status,
              GREATEST((SELECT MAX(p.updated_at) FROM preauth_requests p WHERE p.inward_id = ip.id),
                       (SELECT MAX(c.updated_at) FROM insurance_claims c WHERE c.inward_id = ip.id)) AS last_activity
         FROM inward_patients ip
         LEFT JOIN inward_insurance ii ON ii.inward_id = ip.id
         LEFT JOIN insurers i1 ON i1.id = ii.insurer_id
         LEFT JOIN insurers i2 ON i2.id = ii.tpa_id
        WHERE ip.hospital_id = $1
          AND (EXISTS (SELECT 1 FROM preauth_requests p WHERE p.inward_id = ip.id AND p.status IN ('approved','partially_approved'))
            OR EXISTS (SELECT 1 FROM insurance_claims c WHERE c.inward_id = ip.id AND c.status IN ('approved','settled')))
        ORDER BY last_activity DESC NULLS LAST LIMIT 500`, [hid]);
    res.set("Cache-Control", "no-store");
    res.json(rows.map((r) => ({ ...r, preauth_approved: num(r.preauth_approved), claimed: num(r.claimed), claim_approved: num(r.claim_approved), received: num(r.received) })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get("/history/:inwardId", requireAuth, desk, async (req, res) => {
  try {
    await ready;
    const hid = hospitalOf(req);
    if (!hid) return res.status(400).json({ error: "hospitalId required" });
    const id = req.params.inwardId;
    const adm = (await pool.query(
      `SELECT ip.id, ip.patient_name, ip.ward, ip.bed_number, ip.status AS admission_status, ip.admitted_at, ip.discharged_at, ip.diagnosis,
              (SELECT u.uhid FROM users u WHERE u.id = ip.patient_user_id) AS uhid
         FROM inward_patients ip WHERE ip.id = $1 AND ip.hospital_id = $2`, [id, hid])).rows[0];
    if (!adm) return res.status(404).json({ error: "Not found" });
    const policy = (await pool.query(
      `SELECT ii.*, i1.name AS insurer_name, i2.name AS tpa_name
         FROM inward_insurance ii
         LEFT JOIN insurers i1 ON i1.id = ii.insurer_id
         LEFT JOIN insurers i2 ON i2.id = ii.tpa_id
        WHERE ii.inward_id = $1`, [id])).rows[0] || null;
    const preauths = (await pool.query("SELECT * FROM preauth_requests WHERE inward_id = $1 AND hospital_id = $2 ORDER BY created_at ASC", [id, hid])).rows;
    const claims = (await pool.query("SELECT * FROM insurance_claims WHERE inward_id = $1 AND hospital_id = $2 ORDER BY created_at ASC", [id, hid])).rows;
    const pids = preauths.map((x) => x.id);
    const cids = claims.map((x) => x.id);
    const pEvents = pids.length ? (await pool.query("SELECT preauth_id, kind, amount, note, by_user, by_role, created_at FROM preauth_events WHERE preauth_id = ANY($1) ORDER BY created_at ASC", [pids])).rows : [];
    const cEvents = cids.length ? (await pool.query("SELECT claim_id, kind, amount, note, by_user, by_role, created_at FROM claim_events WHERE claim_id = ANY($1) ORDER BY created_at ASC", [cids])).rows : [];
    const documents = cids.length ? (await pool.query("SELECT claim_id, label, done, done_by, done_at FROM claim_documents WHERE claim_id = ANY($1) ORDER BY claim_id, sort, label", [cids])).rows : [];
    const bill = await billOf(pool, id, hid);
    const timeline = [
      ...pEvents.map((e) => ({ source: "preauth", ref: e.preauth_id, kind: e.kind, amount: e.amount == null ? null : num(e.amount), note: e.note, by: e.by_user, role: e.by_role, at: e.created_at })),
      ...cEvents.map((e) => ({ source: "claim", ref: e.claim_id, kind: e.kind, amount: e.amount == null ? null : num(e.amount), note: e.note, by: e.by_user, role: e.by_role, at: e.created_at })),
    ].sort((a, b) => new Date(a.at) - new Date(b.at));
    const live = (s) => s !== "cancelled" && s !== "rejected" && s !== "draft";
    const sum = (arr, f) => arr.reduce((s, x) => s + num(x[f]), 0);
    const approvedPre = preauths.filter((x) => x.status === "approved" || x.status === "partially_approved");
    const claimApproved = claims.filter((x) => x.status === "approved" || x.status === "settled");
    const settled = claims.filter((x) => x.status === "settled");
    const summary = {
      preauth_asked: sum(preauths.filter((x) => live(x.status)), "requested_amount"),
      preauth_approved: sum(approvedPre, "approved_amount"),
      claimed: sum(claims.filter((x) => live(x.status)), "claim_amount"),
      claim_approved: sum(claimApproved, "approved_amount"),
      received: sum(settled, "settled_amount"),
    };
    summary.pending = Math.max(0, sum(claims.filter((x) => x.status === "approved"), "approved_amount"));
    summary.patient_paid = bill ? bill.paid : 0;
    summary.bill_total = bill ? bill.total : 0;
    res.set("Cache-Control", "no-store");
    res.json({ admission: adm, policy, preauths, claims, documents, timeline, bill, summary });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---- summary cards ----
router.get("/claims/summary", requireAuth, desk, async (req, res) => {
  try {
    await ready;
    const hid = hospitalOf(req);
    if (!hid) return res.status(400).json({ error: "hospitalId required" });
    const { rows } = await pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE status IN ('draft','submitted','query'))::int AS open_count,
         COUNT(*) FILTER (WHERE status IN ('submitted','query'))::int AS with_insurer_count,
         COALESCE(SUM(claim_amount) FILTER (WHERE status IN ('submitted','query')), 0) AS with_insurer_amount,
         COUNT(*) FILTER (WHERE status = 'approved')::int AS awaiting_count,
         COALESCE(SUM(approved_amount) FILTER (WHERE status = 'approved'), 0) AS awaiting_amount,
         COUNT(*) FILTER (WHERE status = 'settled' AND (settled_at AT TIME ZONE 'Asia/Kolkata') >= date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata'))::int AS settled_month_count,
         COALESCE(SUM(settled_amount) FILTER (WHERE status = 'settled' AND (settled_at AT TIME ZONE 'Asia/Kolkata') >= date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata')), 0) AS settled_month_amount
       FROM insurance_claims WHERE hospital_id = $1`, [hid]);
    const r = rows[0];
    res.set("Cache-Control", "no-store");
    res.json({
      openCount: r.open_count, withInsurerCount: r.with_insurer_count, withInsurerAmount: Number(r.with_insurer_amount),
      awaitingCount: r.awaiting_count, awaitingAmount: Number(r.awaiting_amount),
      settledMonthCount: r.settled_month_count, settledMonthAmount: Number(r.settled_month_amount),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---- prefill for a new claim ----
router.get("/claims/context/:inwardId", requireAuth, desk, async (req, res) => {
  try {
    await ready;
    const hid = hospitalOf(req);
    if (!hid) return res.status(400).json({ error: "hospitalId required" });
    const adm = (await pool.query(
      `SELECT ip.id, ip.patient_name, ip.status, ip.discharged_at, ip.diagnosis,
              (ii.inward_id IS NOT NULL) AS insured, ii.coverage_type, ii.policy_number, i1.name AS insurer_name, i2.name AS tpa_name,
              i1.doc_checklist AS insurer_docs, i2.doc_checklist AS tpa_docs
         FROM inward_patients ip
         LEFT JOIN inward_insurance ii ON ii.inward_id = ip.id
         LEFT JOIN insurers i1 ON i1.id = ii.insurer_id
         LEFT JOIN insurers i2 ON i2.id = ii.tpa_id
        WHERE ip.id = $1 AND ip.hospital_id = $2`, [req.params.inwardId, hid])).rows[0];
    if (!adm) return res.status(404).json({ error: "Admission not found" });
    const pre = (await pool.query(
      `SELECT COALESCE(SUM(approved_amount), 0) AS approved FROM preauth_requests
        WHERE inward_id = $1 AND hospital_id = $2 AND status IN ('approved','partially_approved')`, [req.params.inwardId, hid])).rows[0];
    const open = (await pool.query("SELECT id FROM insurance_claims WHERE inward_id=$1 AND status = ANY($2)", [req.params.inwardId, OPEN_STATUSES])).rows[0];
    const bill = await billOf(pool, req.params.inwardId, hid);
    const preApproved = Number(pre.approved) || 0;
    const billTotal = bill ? bill.total : 0;
    const useCap = adm.coverage_type !== "reimbursement" && preApproved > 0 && billTotal > 0;
    const suggested = useCap ? Math.min(billTotal, preApproved) : billTotal;
    const docs = [];
    for (const l of [...(Array.isArray(adm.insurer_docs) ? adm.insurer_docs : []), ...(Array.isArray(adm.tpa_docs) ? adm.tpa_docs : [])]) {
      const s = txt(l, 160);
      if (s && !docs.some((d) => d.toLowerCase() === s.toLowerCase())) docs.push(s);
    }
    res.set("Cache-Control", "no-store");
    res.json({
      patient_name: adm.patient_name, admission_status: adm.status, insured: adm.insured, coverage_type: adm.coverage_type,
      insurer_name: adm.insurer_name, tpa_name: adm.tpa_name, policy_number: adm.policy_number,
      bill, preauth_approved: preApproved, suggested_amount: suggested,
      suggested_basis: useCap ? "bill total, capped at the approved pre-authorisation" : "bill total",
      checklist: docs.length ? docs : DEFAULT_CHECKLIST, checklist_is_default: !docs.length,
      open_claim_id: open ? open.id : null,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---- list ----
router.get("/claims", requireAuth, desk, async (req, res) => {
  try {
    await ready;
    const hid = hospitalOf(req);
    if (!hid) return res.status(400).json({ error: "hospitalId required" });
    const statuses = Object.prototype.hasOwnProperty.call(GROUPS, req.query.group) ? GROUPS[req.query.group] : null;
    const inwardId = txt(req.query.inwardId, 80);
    const { rows } = await pool.query(
      SELECT_ROW + ` WHERE c.hospital_id = $1 AND ($2::text[] IS NULL OR c.status = ANY($2)) AND ($3::text IS NULL OR c.inward_id = $3)
                    ORDER BY c.updated_at DESC LIMIT 500`, [hid, statuses, inwardId]);
    res.set("Cache-Control", "no-store");
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---- create (draft) ----
router.post("/claims", requireAuth, desk, async (req, res) => {
  const client = await pool.connect();
  try {
    await ready;
    const hid = hospitalOf(req);
    if (!hid) return res.status(400).json({ error: "hospitalId required" });
    const b = req.body || {};
    const inwardId = txt(b.inwardId, 80);
    const adm = inwardId ? (await client.query("SELECT id FROM inward_patients WHERE id=$1 AND hospital_id=$2", [inwardId, hid])).rows[0] : null;
    if (!adm) return res.status(404).json({ error: "Admission not found" });
    const ins = (await client.query(
      `SELECT ii.coverage_type, i1.doc_checklist AS insurer_docs, i2.doc_checklist AS tpa_docs
         FROM inward_insurance ii LEFT JOIN insurers i1 ON i1.id = ii.insurer_id LEFT JOIN insurers i2 ON i2.id = ii.tpa_id
        WHERE ii.inward_id=$1 AND ii.hospital_id=$2`, [inwardId, hid])).rows[0];
    if (!ins) return res.status(400).json({ error: "Add the patient's insurance details first" });
    let amount = money(b.claimAmount);
    if (Number.isNaN(amount)) return res.status(400).json({ error: "Claim amount is not valid" });
    if (amount == null) {
      const bill = await billOf(client, inwardId, hid);
      amount = bill ? bill.total : 0;
    }
    const docs = [];
    const fromBody = Array.isArray(b.checklist) ? b.checklist : null;
    for (const l of (fromBody || [...(Array.isArray(ins.insurer_docs) ? ins.insurer_docs : []), ...(Array.isArray(ins.tpa_docs) ? ins.tpa_docs : [])])) {
      const s = txt(l, 160);
      if (s && !docs.some((d) => d.toLowerCase() === s.toLowerCase())) docs.push(s);
    }
    const list = (docs.length ? docs : DEFAULT_CHECKLIST).slice(0, 40);
    const id = nid("cl_");
    await client.query("BEGIN");
    try {
      await client.query(
        "INSERT INTO insurance_claims (id, hospital_id, inward_id, status, claim_amount, notes, created_by) VALUES ($1,$2,$3,'draft',$4,$5,$6)",
        [id, hid, inwardId, amount, txt(b.notes, 2000), who(req).by]);
      for (let i = 0; i < list.length; i++)
        await client.query("INSERT INTO claim_documents (id, claim_id, hospital_id, label, sort) VALUES ($1,$2,$3,$4,$5)", [nid("cd_"), id, hid, list[i], i]);
      await event(client, hid, req, id, "created", amount, null);
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      if (e.code === "23505") return res.status(409).json({ error: "This admission already has an open claim" });
      throw e;
    }
    res.status(201).json({ id });
  } catch (e) { res.status(500).json({ error: e.message }); }
  finally { client.release(); }
});

// ---- detail ----
router.get("/claims/:id", requireAuth, desk, async (req, res) => {
  try {
    await ready;
    const hid = hospitalOf(req);
    if (!hid) return res.status(400).json({ error: "hospitalId required" });
    const claim = (await pool.query(SELECT_ROW + " WHERE c.id = $1 AND c.hospital_id = $2", [req.params.id, hid])).rows[0];
    if (!claim) return res.status(404).json({ error: "Not found" });
    const documents = (await pool.query("SELECT id, label, done, done_by, done_at FROM claim_documents WHERE claim_id=$1 ORDER BY sort, label", [claim.id])).rows;
    const events = (await pool.query("SELECT id, kind, amount, note, by_user, by_role, created_at FROM claim_events WHERE claim_id=$1 ORDER BY created_at ASC", [claim.id])).rows;
    const bill = await billOf(pool, claim.inward_id, hid);
    res.set("Cache-Control", "no-store");
    res.json({ claim, documents, events, bill });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---- edit (draft / query only) ----
router.patch("/claims/:id", requireAuth, desk, async (req, res) => {
  try {
    await ready;
    const hid = hospitalOf(req);
    if (!hid) return res.status(400).json({ error: "hospitalId required" });
    const cur = (await pool.query("SELECT * FROM insurance_claims WHERE id=$1 AND hospital_id=$2", [req.params.id, hid])).rows[0];
    if (!cur) return res.status(404).json({ error: "Not found" });
    const b = req.body || {};
    let amount = b.claimAmount !== undefined ? money(b.claimAmount) : Number(cur.claim_amount);
    if (amount == null || Number.isNaN(amount)) return res.status(400).json({ error: "Claim amount is not valid" });
    const claimRef = b.claimRef !== undefined ? txt(b.claimRef, 80) : cur.claim_ref;
    const notes = b.notes !== undefined ? txt(b.notes, 2000) : cur.notes;
    const u = await pool.query(
      `UPDATE insurance_claims SET claim_amount=$3, claim_ref=$4, notes=$5, updated_at=now()
        WHERE id=$1 AND hospital_id=$2 AND status IN ('draft','query') RETURNING id`, [cur.id, hid, amount, claimRef, notes]);
    if (!u.rowCount) return res.status(409).json({ error: "This claim can no longer be edited. Refresh the page." });
    await event(pool, hid, req, cur.id, "edited", amount, null);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---- document checklist ----
async function editableClaim(req, res) {
  const hid = hospitalOf(req);
  if (!hid) { res.status(400).json({ error: "hospitalId required" }); return null; }
  const c = (await pool.query("SELECT id, status FROM insurance_claims WHERE id=$1 AND hospital_id=$2", [req.params.id, hid])).rows[0];
  if (!c) { res.status(404).json({ error: "Not found" }); return null; }
  if (!["draft", "query"].includes(c.status)) { res.status(409).json({ error: "The checklist can only be changed while the claim is a draft or has a query open." }); return null; }
  return { hid, c };
}

router.put("/claims/:id/documents/:docId", requireAuth, desk, async (req, res) => {
  try {
    await ready;
    const x = await editableClaim(req, res); if (!x) return;
    const done = !!(req.body && req.body.done);
    const u = await pool.query(
      `UPDATE claim_documents SET done=$3, done_by=CASE WHEN $3 THEN $4 ELSE NULL END, done_at=CASE WHEN $3 THEN now() ELSE NULL END
        WHERE id=$1 AND claim_id=$2 RETURNING id`, [req.params.docId, x.c.id, done, who(req).by]);
    if (!u.rowCount) return res.status(404).json({ error: "Item not found" });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post("/claims/:id/documents", requireAuth, desk, async (req, res) => {
  try {
    await ready;
    const x = await editableClaim(req, res); if (!x) return;
    const label = txt(req.body && req.body.label, 160);
    if (!label) return res.status(400).json({ error: "Enter the document name" });
    const dup = (await pool.query("SELECT 1 FROM claim_documents WHERE claim_id=$1 AND lower(label)=lower($2)", [x.c.id, label])).rows[0];
    if (dup) return res.status(409).json({ error: "That document is already on the list" });
    const n = (await pool.query("SELECT COUNT(*)::int AS n, COALESCE(MAX(sort), -1) + 1 AS next FROM claim_documents WHERE claim_id=$1", [x.c.id])).rows[0];
    if (n.n >= 40) return res.status(400).json({ error: "The checklist is full" });
    await pool.query("INSERT INTO claim_documents (id, claim_id, hospital_id, label, sort) VALUES ($1,$2,$3,$4,$5)", [nid("cd_"), x.c.id, x.hid, label, n.next]);
    res.status(201).json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete("/claims/:id/documents/:docId", requireAuth, desk, async (req, res) => {
  try {
    await ready;
    const x = await editableClaim(req, res); if (!x) return;
    await pool.query("DELETE FROM claim_documents WHERE id=$1 AND claim_id=$2", [req.params.docId, x.c.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---- status changes ----
const ACTIONS = {
  submit:  { from: ["draft"], to: "submitted", ev: "submitted" },
  query:   { from: ["submitted"], to: "query", ev: "query", needNote: "Enter what the insurer or TPA asked for" },
  reply:   { from: ["query"], to: "submitted", ev: "query_reply", needNote: "Enter your reply to the insurer or TPA" },
  approve: { from: ["submitted", "query"], to: "approved", ev: "approved" },
  reject:  { from: ["submitted", "query"], to: "rejected", ev: "rejected", needNote: "Enter the rejection reason" },
  cancel:  { from: ["draft", "submitted", "query", "approved"], to: "cancelled", ev: "cancelled" },
  settle:  { from: ["submitted", "query", "approved"] },
  reverse: { from: ["settled"] },
};

router.post("/claims/:id/action", requireAuth, desk, async (req, res) => {
  const client = await pool.connect();
  let inTx = false;
  try {
    await ready;
    const hid = hospitalOf(req);
    if (!hid) return res.status(400).json({ error: "hospitalId required" });
    const b = req.body || {};
    const action = String(b.action || "");
    const a = Object.prototype.hasOwnProperty.call(ACTIONS, action) ? ACTIONS[action] : null;
    if (!a) return res.status(400).json({ error: "Unknown action" });
    if (action === "reverse" && !isAdmin(req)) return res.status(403).json({ error: "Only the hospital admin can reverse a settlement" });
    const note = txt(b.note, 1000);
    if (a.needNote && !note) return res.status(400).json({ error: a.needNote });

    await client.query("BEGIN"); inTx = true;
    const cur = (await client.query("SELECT * FROM insurance_claims WHERE id=$1 AND hospital_id=$2 FOR UPDATE", [req.params.id, hid])).rows[0];
    if (!cur) { await client.query("ROLLBACK"); inTx = false; return res.status(404).json({ error: "Not found" }); }
    if (!a.from.includes(cur.status)) {
      await client.query("ROLLBACK"); inTx = false;
      return res.status(409).json({ error: "This claim is already " + cur.status + ". Refresh the page." });
    }
    const fail = async (code, error, extra) => { await client.query("ROLLBACK"); inTx = false; return res.status(code).json({ error, ...(extra || {}) }); };
    const claimAmount = Number(cur.claim_amount);
    let beforeDischarge = false;

    if (action === "submit") {
      const adm = (await client.query("SELECT status FROM inward_patients WHERE id=$1 AND hospital_id=$2", [cur.inward_id, hid])).rows[0];
      if (!adm) return fail(404, "Admission not found");
      beforeDischarge = adm.status !== "discharged";
      if (!(claimAmount > 0)) return fail(400, "Enter the claim amount before submitting");
      const bill = await billOf(client, cur.inward_id, hid);
      if (bill && claimAmount > bill.total + 0.009) return fail(400, "The claim amount is more than the final bill (" + bill.total.toLocaleString("en-IN") + ")");
      const dc = (await client.query("SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE NOT done)::int AS missing FROM claim_documents WHERE claim_id=$1", [cur.id])).rows[0];
      if (dc.missing > 0 && !b.allowIncomplete) return fail(400, dc.missing + " of " + dc.total + " documents are not ticked yet.", { incompleteDocs: dc.missing });
    }

    const sets = ["status=$3", "updated_at=now()"];
    const vals = [cur.id, hid, a.to || null];
    let evKind = a.ev, amount = null, evNote = note, paymentId = null, postedAmount = null;
    const put = (col, v) => { vals.push(v); sets.push(col + "=$" + vals.length); };

    if (action === "submit") {
      sets.push("submitted_at=now()"); amount = claimAmount;
      evNote = [beforeDischarge && "Submitted before discharge", b.allowIncomplete && "Documents pending", note].filter(Boolean).join(" \u00b7 ") || null;
    }
    if (action === "approve") {
      const amt = money(b.amount);
      if (amt == null || Number.isNaN(amt) || amt <= 0) return fail(400, "Enter the approved amount");
      if (amt > claimAmount + 0.009) return fail(400, "The approved amount is more than the claim (" + claimAmount.toLocaleString("en-IN") + ")");
      put("approved_amount", amt); put("approval_ref", txt(b.ref, 80)); put("decision_note", note); sets.push("decided_at=now()");
      amount = amt;
    }
    if (action === "reject") { put("decision_note", note); sets.push("decided_at=now()"); }
    if (action === "settle") {
      const amt = money(b.amount);
      if (amt == null || Number.isNaN(amt) || amt <= 0) return fail(400, "Enter the amount received from the insurer or TPA");
      const cap = cur.approved_amount != null ? Number(cur.approved_amount) : claimAmount;
      if (amt > cap + 0.009) return fail(400, "The amount is more than the " + (cur.approved_amount != null ? "approved amount" : "claim amount") + " (" + cap.toLocaleString("en-IN") + ")");
      const ref = txt(b.ref, 80);
      if (!ref) return fail(400, "Enter the payment reference (UTR / cheque number)");
      let paidOn = txt(b.paidOn, 10) || todayIST();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(paidOn) || paidOn > todayIST()) return fail(400, "The payment date is not valid");
      const cov = (await client.query("SELECT coverage_type FROM inward_insurance WHERE inward_id=$1", [cur.inward_id])).rows[0];
      if ((!cov || cov.coverage_type !== "reimbursement") && !b.acknowledgeExisting) {
        const mp = (await client.query(
          "SELECT COALESCE(SUM(CASE WHEN kind='refund' THEN -amount ELSE amount END), 0) AS amt FROM ipd_payments WHERE inward_id=$1 AND hospital_id=$2 AND lower(mode)='insurance' AND id NOT IN (SELECT payment_id FROM insurance_claims WHERE inward_id=$1 AND payment_id IS NOT NULL)",
          [cur.inward_id, hid])).rows[0];
        const manual = Number(mp.amt) || 0;
        if (manual > 0.009) return fail(409, "An insurance payment of Rs. " + manual.toLocaleString("en-IN") + " is already on this bill (entered by hand). Recording this settlement as well would count the insurer's money twice.", { existingInsurancePayment: manual });
      }
      // Reimbursement: the insurer pays the patient, not the hospital, so nothing is added to the hospital bill.
      if (!cov || cov.coverage_type !== "reimbursement") {
        const nm = (await client.query(
          "SELECT i1.name AS insurer, i2.name AS tpa FROM inward_insurance ii LEFT JOIN insurers i1 ON i1.id=ii.insurer_id LEFT JOIN insurers i2 ON i2.id=ii.tpa_id WHERE ii.inward_id=$1", [cur.inward_id])).rows[0] || {};
        paymentId = nid("ipy_");
        await client.query(
          `INSERT INTO ipd_payments (id, inward_id, hospital_id, amount, kind, mode, note, received_by)
           VALUES ($1,$2,$3,$4,'payment','insurance',$5,$6)`,
          [paymentId, cur.inward_id, hid, amt, ("Insurance settlement" + (nm.tpa || nm.insurer ? " - " + (nm.tpa || nm.insurer) : "") + " - Ref " + ref).slice(0, 200), req.user.id]);
        postedAmount = amt;
      }
      put("settled_amount", amt); put("settlement_ref", ref); put("settled_on", paidOn); put("payment_id", paymentId);
      sets.push("settled_at=now()");
      if (cur.approved_amount == null) put("approved_amount", amt);
      vals[2] = "settled"; evKind = "settled"; amount = amt;
      evNote = [ref && "Ref " + ref, paidOn && "Paid " + paidOn, postedAmount == null ? "Reimbursement: not added to the hospital bill" : null, note].filter(Boolean).join(" · ");
    }
    if (action === "reverse") {
      const reason = txt(b.reason || b.note, 300);
      if (!reason || reason.length < 3) return fail(400, "Please give a reason for reversing the settlement (at least 3 characters).");
      if (cur.payment_id) {
        await client.query("DELETE FROM ipd_payments WHERE id=$1 AND inward_id=$2", [cur.payment_id, cur.inward_id]);
        await client.query(
          "INSERT INTO ipd_bill_audit (id, inward_id, hospital_id, action, detail, reason, by_user, by_role) VALUES ($1,$2,$3,'payment_remove',$4::jsonb,$5,$6,$7)",
          [nid("iba_"), cur.inward_id, hid, JSON.stringify({ paymentId: cur.payment_id, amount: Number(cur.settled_amount), via: "insurance_claim_reversal", claimId: cur.id }), reason, req.user.id, req.user.role]);
      }
      vals[2] = "approved"; evKind = "settlement_reversed"; amount = cur.settled_amount != null ? Number(cur.settled_amount) : null; evNote = reason;
      sets.push("settled_amount=NULL", "settlement_ref=NULL", "settled_on=NULL", "payment_id=NULL", "settled_at=NULL");
    }

    const u = await client.query("UPDATE insurance_claims SET " + sets.join(", ") + " WHERE id=$1 AND hospital_id=$2 RETURNING status", vals);
    if (!u.rowCount) return fail(409, "This claim just changed. Refresh the page.");
    await event(client, hid, req, cur.id, evKind, amount, evNote);
    await client.query("COMMIT"); inTx = false;
    const out = { ok: true, status: u.rows[0].status };
    if (action === "settle" || action === "reverse") out.bill = await billOf(pool, cur.inward_id, hid);
    if (action === "settle") out.postedToBill = postedAmount != null;
    res.json(out);
  } catch (e) {
    if (inTx) await client.query("ROLLBACK").catch(() => {});
    if (e.code === "23505") return res.status(409).json({ error: "Another claim is already open for this admission, so this one cannot be reopened." });
    res.status(500).json({ error: e.message });
  } finally { client.release(); }
});

module.exports = router;
