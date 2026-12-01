"use strict";
// How much of an IPD bill the insurer has authorised but not yet paid ("insurance receivable").
// Used by the bill, and by the discharge / bed-vacate checks so a cashless patient can be discharged
// once only the patient's own share is left. Never throws: on any problem it returns 0, which keeps
// the original rule (the whole balance must be paid). Safe inside a transaction (uses a savepoint).
let ready = false, checkedAt = 0;
async function tablesReady(db) {
  if (ready) return true;
  if (Date.now() - checkedAt < 30000) return false;
  checkedAt = Date.now();
  const r = await db.query(
    "SELECT to_regclass('public.preauth_requests') IS NOT NULL AND to_regclass('public.insurance_claims') IS NOT NULL AND to_regclass('public.inward_insurance') IS NOT NULL AS ok");
  ready = !!(r.rows[0] && r.rows[0].ok);
  return ready;
}
const r2 = (n) => Math.round(n * 100) / 100;

async function insuranceReceivable(db, inwardId, hospitalId, balance) {
  const bal = Number(balance) || 0;
  if (bal <= 0.009) return 0;
  let sp = false;
  try {
    if (!(await tablesReady(db))) return 0;
    if (db.release) { try { await db.query("SAVEPOINT insrec"); sp = true; } catch (_) { sp = false; } }
    const { rows } = await db.query(
      `SELECT
         (SELECT coverage_type FROM inward_insurance WHERE inward_id=$1 AND hospital_id=$2) AS cov,
         COALESCE((SELECT SUM(approved_amount) FROM preauth_requests WHERE inward_id=$1 AND hospital_id=$2 AND status IN ('approved','partially_approved')), 0) AS pre,
         (SELECT status FROM insurance_claims WHERE inward_id=$1 AND hospital_id=$2 AND status<>'cancelled' ORDER BY updated_at DESC LIMIT 1) AS claim_status,
         (SELECT approved_amount FROM insurance_claims WHERE inward_id=$1 AND hospital_id=$2 AND status<>'cancelled' ORDER BY updated_at DESC LIMIT 1) AS claim_amount,
         COALESCE((SELECT SUM(CASE WHEN kind='refund' THEN -amount ELSE amount END) FROM ipd_payments WHERE inward_id=$1 AND hospital_id=$2 AND lower(mode)='insurance'), 0) AS ins_paid`,
      [inwardId, hospitalId]);
    if (sp) await db.query("RELEASE SAVEPOINT insrec");
    const row = rows[0];
    if (!row || !row.cov || row.cov === "reimbursement") return 0;
    const cs = row.claim_status;
    if (cs === "settled" || cs === "rejected") return 0;
    let authorised = Number(row.pre) || 0;
    if (cs === "approved" && row.claim_amount != null) authorised = Number(row.claim_amount) || 0;
    return r2(Math.max(0, Math.min(bal, authorised - (Number(row.ins_paid) || 0))));
  } catch (_) {
    if (sp) await db.query("ROLLBACK TO SAVEPOINT insrec").catch(() => {});
    return 0;
  }
}

module.exports = { insuranceReceivable };
