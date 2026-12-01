"use strict";
// Live insurance summary for one IPD bill. Nothing is copied into billing: it is read from the claim,
// pre-authorisation and insurance-details tables every time the bill is built, so the bill always matches
// what the Insurance desk has entered, and there is nothing to re-enter. Never throws (returns null).
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const num = (v) => (v == null ? null : Number(v));

async function q(db, sql, params) {
  let sp = false;
  try {
    if (db.release) { try { await db.query("SAVEPOINT inssum"); sp = true; } catch (_) { sp = false; } }
    const r = await db.query(sql, params);
    if (sp) await db.query("RELEASE SAVEPOINT inssum");
    return r.rows;
  } catch (_) {
    if (sp) await db.query("ROLLBACK TO SAVEPOINT inssum").catch(() => {});
    return [];
  }
}

async function insuranceSummary(db, inwardId, hospitalId, b) {
  try {
    const ins = (await q(db,
      `SELECT ii.policy_number, ii.member_id, ii.coverage_type, i1.name AS insurer_name, i2.name AS tpa_name
         FROM inward_insurance ii
         LEFT JOIN insurers i1 ON i1.id = ii.insurer_id
         LEFT JOIN insurers i2 ON i2.id = ii.tpa_id
        WHERE ii.inward_id = $1 AND ii.hospital_id = $2`, [inwardId, hospitalId]))[0];
    if (!ins) return null;
    const claim = (await q(db,
      `SELECT id, status, claim_amount, approved_amount, settled_amount, claim_ref, approval_ref, settlement_ref
         FROM insurance_claims
        WHERE inward_id = $1 AND hospital_id = $2 AND status <> 'cancelled'
        ORDER BY updated_at DESC LIMIT 1`, [inwardId, hospitalId]))[0] || null;
    const pre = (await q(db,
      `SELECT COALESCE(SUM(approved_amount), 0) AS amt
         FROM preauth_requests
        WHERE inward_id = $1 AND hospital_id = $2 AND status IN ('approved','partially_approved')`, [inwardId, hospitalId]))[0];
    const paidRow = (await q(db,
      `SELECT COALESCE(SUM(CASE WHEN kind='refund' THEN -amount ELSE amount END), 0) AS amt
         FROM ipd_payments WHERE inward_id = $1 AND hospital_id = $2 AND lower(mode) = 'insurance'`, [inwardId, hospitalId]))[0];

    const total = Number(b.total) || 0;
    const preAmt = pre ? Number(pre.amt) || 0 : 0;
    const cs = claim ? claim.status : null;
    const cashless = ins.coverage_type !== "reimbursement";
    let cover = 0;
    if (cashless && cs !== "rejected") {
      if (cs === "settled") cover = Number(claim.settled_amount != null ? claim.settled_amount : claim.approved_amount) || 0;
      else if (cs === "approved" && claim.approved_amount != null) cover = Number(claim.approved_amount) || 0;
      else cover = preAmt;
    }
    cover = r2(Math.min(cover, total));
    const receivable = r2(b.receivable);
    return {
      insurer: ins.insurer_name || null,
      tpa: ins.tpa_name || null,
      policyNumber: ins.policy_number || null,
      memberId: ins.member_id || null,
      coverageType: ins.coverage_type || null,
      claimId: claim ? claim.id : null,
      claimRef: claim ? claim.claim_ref || null : null,
      approvalRef: claim ? claim.approval_ref || null : null,
      settlementRef: claim ? claim.settlement_ref || null : null,
      claimStatus: cs,
      claimedAmount: claim ? num(claim.claim_amount) : null,
      approvedAmount: claim && claim.approved_amount != null ? num(claim.approved_amount) : (preAmt > 0 ? preAmt : null),
      preauthApproved: r2(preAmt),
      coverage: cover,
      insurancePaid: r2(paidRow ? paidRow.amt : 0),
      receivable,
      patientShare: r2(Math.max(0, total - cover)),
      patientPayable: r2(Math.max(0, (Number(b.total) || 0) - (Number(b.paid) || 0) - receivable)),
    };
  } catch (_) { return null; }
}

module.exports = { insuranceSummary };