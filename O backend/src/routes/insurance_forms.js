"use strict";
// Insurance desk (Step 5): the data behind the standard pre-authorisation form.
// Read-only. The PDF itself is drawn in the browser from this JSON, so the server needs no new package.
// Every field is read from what the hospital already entered (admission, insurance, pre-authorisation),
// so nothing is typed twice.
const express = require("express");
const { pool } = require("../db/init");
const { requireAuth } = require("../middleware/auth");
const { requireAnyPerm } = require("./permissions");

const router = express.Router();
const desk = requireAnyPerm("insurance");
const hospitalOf = (req) =>
  req.user.role === "admin" ? (req.body?.hospitalId || req.query.hospitalId) : req.user.hospitalId;
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const numOrNull = (v) => (v == null ? null : num(v));

router.get("/preauth/:id/form-data", requireAuth, desk, async (req, res) => {
  try {
    const hid = hospitalOf(req);
    if (!hid) return res.status(400).json({ error: "hospitalId required" });
    const { rows } = await pool.query(
      `SELECT pr.id, pr.kind, pr.status, pr.diagnosis, pr.proposed_treatment, pr.expected_stay_days,
              pr.doctor_name, pr.clinical_notes, pr.requested_amount, pr.created_at, pr.submitted_at,
              par.approved_amount AS parent_approved, par.approval_ref AS parent_ref,
              ip.patient_name, ip.age, ip.gender, ip.phone, ip.ward, ip.bed_number, ip.admitted_at,
              ip.admitting_doctor_name, ip.diagnosis AS admission_diagnosis,
              u.uhid, u.area,
              h.name AS hospital_name, h.address AS hospital_address, h.phone AS hospital_phone,
              ii.policy_number, ii.member_id, ii.policy_holder, ii.coverage_type, ii.sum_insured, ii.verification,
              to_char(ii.policy_valid_till, 'YYYY-MM-DD') AS policy_valid_till,
              i1.name AS insurer_name, i2.name AS tpa_name,
              COALESCE((SELECT w.daily_rate FROM wards w WHERE w.hospital_id = ip.hospital_id AND w.name = ip.ward LIMIT 1), 0) AS room_rate
         FROM preauth_requests pr
         JOIN inward_patients ip ON ip.id = pr.inward_id
         LEFT JOIN preauth_requests par ON par.id = pr.parent_id
         LEFT JOIN users u ON u.id = ip.patient_user_id
         LEFT JOIN hospitals h ON h.id = ip.hospital_id
         LEFT JOIN inward_insurance ii ON ii.inward_id = pr.inward_id
         LEFT JOIN insurers i1 ON i1.id = ii.insurer_id
         LEFT JOIN insurers i2 ON i2.id = ii.tpa_id
        WHERE pr.id = $1 AND pr.hospital_id = $2`, [req.params.id, hid]);
    const r = rows[0];
    if (!r) return res.status(404).json({ error: "Not found" });
    const days = r.expected_stay_days == null ? null : num(r.expected_stay_days);
    const roomRate = num(r.room_rate);
    res.set("Cache-Control", "no-store");
    res.json({
      generatedAt: new Date().toISOString(),
      hospital: { name: r.hospital_name || "", address: r.hospital_address || "", phone: r.hospital_phone || "" },
      patient: {
        name: r.patient_name || "", age: r.age, gender: r.gender || "", phone: r.phone || "", uhid: r.uhid || "",
        area: r.area || "", ward: r.ward || "", bed: r.bed_number || "", admittedAt: r.admitted_at,
        admittingDoctor: r.admitting_doctor_name || "", admissionDiagnosis: r.admission_diagnosis || "",
      },
      insurance: {
        insurer: r.insurer_name || "", tpa: r.tpa_name || "", policyNumber: r.policy_number || "", memberId: r.member_id || "",
        policyHolder: r.policy_holder || "", validTill: r.policy_valid_till || "", sumInsured: numOrNull(r.sum_insured),
        coverageType: r.coverage_type || "", verification: r.verification || "",
      },
      request: {
        id: r.id, kind: r.kind, status: r.status, diagnosis: r.diagnosis || "", proposedTreatment: r.proposed_treatment || "",
        expectedStayDays: days, doctor: r.doctor_name || "", clinicalNotes: r.clinical_notes || "",
        requestedAmount: num(r.requested_amount), createdAt: r.created_at, submittedAt: r.submitted_at,
        previouslyApproved: numOrNull(r.parent_approved), previousRef: r.parent_ref || "",
      },
      estimate: { roomRatePerDay: roomRate, days, roomTotal: days != null && roomRate > 0 ? Math.round(roomRate * days * 100) / 100 : null },
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
