"use strict";
// Links an admission to the patient's own login account. Account-level only: never by name or phone.
// Tries each way in turn and uses the first that works, so a missing column cannot break the caller.
async function tryRows(db, sql, params) {
  try { return (await db.query(sql, params)).rows; } catch (_) { return null; }
}

// The patient account id behind one admission, or null.
async function userIdOfAdmission(db, inwardId, hospitalId) {
  const a = await tryRows(db,
    "SELECT patient_user_id AS uid FROM inward_patients WHERE id = $1 AND hospital_id = $2", [inwardId, hospitalId]);
  if (a && a[0] && a[0].uid) return String(a[0].uid);
  const b = await tryRows(db,
    "SELECT u.id AS uid FROM inward_patients ip JOIN users u ON u.uhid = ip.uhid " +
    "WHERE ip.id = $1 AND ip.hospital_id = $2 AND ip.uhid IS NOT NULL AND ip.uhid <> ''", [inwardId, hospitalId]);
  if (b && b[0] && b[0].uid) return String(b[0].uid);
  return null;
}

// The admissions that belong to one patient account (newest first, max 20).
async function staysOfUser(db, userId) {
  const queries = [
    "SELECT id, hospital_id, admitted_at FROM inward_patients WHERE patient_user_id = $1",
    "SELECT ip.id, ip.hospital_id, ip.admitted_at FROM inward_patients ip JOIN users u ON u.uhid = ip.uhid " +
    "WHERE u.id = $1 AND ip.uhid IS NOT NULL AND ip.uhid <> ''",
  ];
  const seen = new Map();
  for (const q of queries) {
    const rows = await tryRows(db, q, [userId]);
    for (const r of rows || []) if (!seen.has(r.id)) seen.set(r.id, r);
  }
  return [...seen.values()]
    .sort((x, y) => new Date(y.admitted_at || 0) - new Date(x.admitted_at || 0))
    .slice(0, 20)
    .map((r) => ({ id: r.id, hospital_id: r.hospital_id }));
}

module.exports = { userIdOfAdmission, staysOfUser };