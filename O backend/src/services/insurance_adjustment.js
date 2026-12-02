"use strict";
// Insurance Adjustment on an IPD bill: the insurer-approved claim amount that is deducted from what the patient owes.
//  - Only an APPROVED claim counts (not draft, submitted, query, rejected, cancelled). Reimbursement claims never count
//    (the insurer pays the patient, not the hospital).
//  - amount = approved amount - insurance money already posted on the bill, capped at the open balance, so when the
//    insurer's settlement is recorded it moves from "adjustment" to a real payment and is never deducted twice.
//  - One row per admission (inward_id is the key) so it cannot be duplicated. Every change is written to a history
//    table and to ipd_bill_audit. Never throws: on any problem the adjustment is simply 0.
const { randomBytes } = require("crypto");
const { pool } = require("../db/init");

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const nid = (p) => p + randomBytes(6).toString("hex");

pool.query(`CREATE TABLE IF NOT EXISTS ipd_insurance_adjustments (
  inward_id TEXT PRIMARY KEY, hospital_id TEXT NOT NULL, claim_id TEXT,
  amount NUMERIC(12,2) NOT NULL DEFAULT 0, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`)
  .then(() => pool.query(`CREATE TABLE IF NOT EXISTS ipd_insurance_adjustment_history (
    id TEXT PRIMARY KEY, inward_id TEXT NOT NULL, hospital_id TEXT NOT NULL, claim_id TEXT, action TEXT NOT NULL,
    old_amount NUMERIC(12,2) NOT NULL DEFAULT 0, new_amount NUMERIC(12,2) NOT NULL DEFAULT 0, reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now())`))
  .then(() => pool.query("CREATE INDEX IF NOT EXISTS idx_insadjh_inward ON ipd_insurance_adjustment_history(inward_id)"))
  .catch((e) => console.warn("[insurance_adjustment] migration:", e.message));

// Runs fn inside a savepoint when db is a transaction client, so a failure never poisons the caller's transaction.
async function guarded(db, name, fn, fallback) {
  let sp = false;
  try {
    if (db.release) { try { await db.query("SAVEPOINT " + name); sp = true; } catch (_) { sp = false; } }
    const v = await fn();
    if (sp) await db.query("RELEASE SAVEPOINT " + name);
    return v;
  } catch (_) {
    if (sp) await db.query("ROLLBACK TO SAVEPOINT " + name).catch(() => {});
    return fallback;
  }
}

// Read-only: what the adjustment should be right now. gross = total - paid (before any adjustment).
async function amountFor(db, inwardId, hospitalId, gross) {
  const none = { amount: 0, claimId: null, claimStatus: null };
  const g = Number(gross) || 0;
  return guarded(db, "insadj_calc", async () => {
    const { rows } = await db.query(
      `SELECT
         (SELECT coverage_type FROM inward_insurance WHERE inward_id=$1 AND hospital_id=$2) AS cov,
         (SELECT id FROM insurance_claims WHERE inward_id=$1 AND hospital_id=$2 AND status<>'cancelled' ORDER BY updated_at DESC LIMIT 1) AS claim_id,
         (SELECT status FROM insurance_claims WHERE inward_id=$1 AND hospital_id=$2 AND status<>'cancelled' ORDER BY updated_at DESC LIMIT 1) AS claim_status,
         (SELECT approved_amount FROM insurance_claims WHERE inward_id=$1 AND hospital_id=$2 AND status<>'cancelled' ORDER BY updated_at DESC LIMIT 1) AS approved,
         COALESCE((SELECT SUM(CASE WHEN kind='refund' THEN -amount ELSE amount END) FROM ipd_payments WHERE inward_id=$1 AND hospital_id=$2 AND lower(mode)='insurance'), 0) AS ins_paid,
         COALESCE((SELECT SUM(approved_amount) FROM preauth_requests WHERE inward_id=$1 AND hospital_id=$2 AND status IN ('approved','partially_approved')), 0) AS pre`,
      [inwardId, hospitalId]);
    const x = rows[0];
    if (!x || !x.cov || x.cov === "reimbursement") return { ...none, claimId: x ? x.claim_id : null, claimStatus: x ? x.claim_status : null };
    const out = { amount: 0, claimId: x.claim_id || null, claimStatus: x.claim_status || null };
    const cs = x.claim_status;
    if (g <= 0.009 || cs === "settled" || cs === "rejected") return out;
    let authorised = Number(x.pre) || 0;
    out.source = "preauth";
    if (cs === "approved" && x.approved != null) {
      authorised = Number(x.approved) || 0;
      out.source = "claim";
    }
    out.amount = r2(Math.max(0, Math.min(g, authorised - (Number(x.ins_paid) || 0))));
    return out;
  }, none);
}

// Keeps the stored adjustment (and its history) in step with the claim. Returns the current amount.
async function syncAdjustment(db, inwardId, hospitalId, gross) {
  const cur = await amountFor(db, inwardId, hospitalId, gross);
  await guarded(db, "insadj_sync", async () => {
    const old = (await db.query("SELECT amount FROM ipd_insurance_adjustments WHERE inward_id=$1", [inwardId])).rows[0];
    const oldAmt = old ? Number(old.amount) || 0 : 0;
    if (!old && cur.amount <= 0.009) return;
    if (Math.abs(oldAmt - cur.amount) < 0.005) return;
    const up = await db.query(
      `INSERT INTO ipd_insurance_adjustments (inward_id, hospital_id, claim_id, amount, updated_at) VALUES ($1,$2,$3,$4, now())
       ON CONFLICT (inward_id) DO UPDATE SET claim_id=EXCLUDED.claim_id, amount=EXCLUDED.amount, updated_at=now()
       WHERE ipd_insurance_adjustments.amount IS DISTINCT FROM EXCLUDED.amount`,
      [inwardId, hospitalId, cur.claimId, cur.amount]);
    if (!up.rowCount) return; // another request already recorded this change
    const action = cur.amount <= 0.009 ? "removed" : oldAmt <= 0.009 ? "added" : "updated";
    const reason = action === "removed"
      ? (cur.claimStatus === "settled" ? "Claim settled: the insurer's payment is now on the bill" : cur.claimStatus === "rejected" ? "Claim rejected" : "Claim is no longer approved")
      : action === "added" ? (cur.source === "preauth" ? "Pre-auth approved" : "Claim approved") : "Approved amount or insurer payments changed";
    await db.query(
      "INSERT INTO ipd_insurance_adjustment_history (id, inward_id, hospital_id, claim_id, action, old_amount, new_amount, reason) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
      [nid("iah_"), inwardId, hospitalId, cur.claimId, action, oldAmt, cur.amount, reason]);
    await db.query(
      "INSERT INTO ipd_bill_audit (id, inward_id, hospital_id, action, detail, reason, by_user, by_role) VALUES ($1,$2,$3,'insurance_adjustment',$4::jsonb,$5,'system','system')",
      [nid("iba_"), inwardId, hospitalId, JSON.stringify({ claimId: cur.claimId, from: oldAmt, to: cur.amount, action }), reason]).catch(() => {});
  }, null);
  return cur.amount;
}

// For the Billing page's outstanding list: subtract each admission's adjustment from its balance, in place,
// and drop admissions that have nothing left for the patient to pay.
async function applyToOutstanding(db, hospitalId, rows) {
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    const a = await amountFor(db, r.id, hospitalId, Number(r.balance) || 0);
    if (a.amount > 0) r.balance = r2((Number(r.balance) || 0) - a.amount);
    if ((Number(r.balance) || 0) <= 0.009) rows.splice(i, 1);
  }
}

module.exports = { amountFor, syncAdjustment, applyToOutstanding };