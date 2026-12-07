"use strict";
// Date-range Excel downloads for hospital admins: patients (OPD + inward) and laboratory.
// Read-only: this file never writes to the database.
const express = require("express");
const ExcelJS = require("exceljs");
const { pool } = require("../db/init");
const { requireAuth } = require("../middleware/auth");
const { requireAnyPerm } = require("./permissions");

const router = express.Router();
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

function hospitalOf(req) {
  if (req.user.role !== "admin") return req.user.hospitalId;
  return req.query.hospitalId || null;
}

function readRange(req, res) {
  const from = String(req.query.from || "");
  const to = String(req.query.to || "");
  if (!DATE_RE.test(from) || !DATE_RE.test(to) || from > to) {
    res.status(400).json({ error: "Pick a valid From and To date." });
    return null;
  }
  const days = (new Date(to + "T00:00:00Z") - new Date(from + "T00:00:00Z")) / 86400000;
  if (days > 366) {
    res.status(400).json({ error: "Please pick a range of one year or less." });
    return null;
  }
  return { from, to };
}

function ist(v) {
  if (!v) return "";
  const d = new Date(v);
  return isNaN(d.getTime()) ? String(v) : d.toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });
}

function meds(raw) {
  try {
    const a = typeof raw === "string" ? JSON.parse(raw || "[]") : (raw || []);
    return (Array.isArray(a) ? a : [])
      .map((i) => (String(i.name || "") + (i.dosage ? " - " + i.dosage : "") + (i.frequency ? " (" + i.frequency + ")" : "") + (i.duration ? " for " + i.duration : "")).trim())
      .filter(Boolean)
      .join("; ");
  } catch (e) {
    return "";
  }
}

function sheet(wb, name, cols, rows) {
  const ws = wb.addWorksheet(name);
  ws.columns = cols.map((c) => ({ header: c[0], key: c[1], width: c[2] }));
  ws.getRow(1).font = { bold: true };
  ws.views = [{ state: "frozen", ySplit: 1 }];
  rows.forEach((r) => ws.addRow(r));
  return ws;
}

async function send(res, wb, filename) {
  const buf = await wb.xlsx.writeBuffer();
  res.setHeader("Content-Type", XLSX_TYPE);
  res.setHeader("Content-Disposition", 'attachment; filename="' + filename + '"');
  res.send(Buffer.from(buf));
}

// GET /api/hospital-range-export/patients?from=YYYY-MM-DD&to=YYYY-MM-DD
router.get("/patients", requireAuth, requireAnyPerm("all_patients", "live_patients", "billing"), async (req, res) => {
  try {
    const hospitalId = hospitalOf(req);
    if (!hospitalId) return res.status(400).json({ error: "hospitalId is required" });
    const range = readRange(req, res);
    if (!range) return;

    // Outpatient visits
    const bq = await pool.query(
      `SELECT b.*, (SELECT u.uhid FROM users u WHERE u.id = b.patient_id) AS uhid
         FROM bookings b JOIN doctors d ON d.id = b.doctor_id
        WHERE d.hospital_id = $1 AND b.date >= $2 AND b.date <= $3
        ORDER BY b.date, b.session, b.token_number
        LIMIT 50000`,
      [hospitalId, range.from, range.to]
    );
    const bookings = bq.rows;
    const rx = {};
    if (bookings.length) {
      const pq = await pool.query(
        `SELECT booking_id, items, notes, status, bill_amount FROM prescriptions
          WHERE booking_id = ANY($1::text[]) ORDER BY created_at`,
        [bookings.map((b) => b.id)]
      );
      for (const p of pq.rows) {
        const o = rx[p.booking_id] || (rx[p.booking_id] = { meds: [], notes: [], status: [], bill: 0 });
        const m = meds(p.items);
        if (m) o.meds.push(m);
        if (p.notes) o.notes.push(String(p.notes));
        if (p.status) o.status.push(String(p.status));
        o.bill += Number(p.bill_amount) || 0;
      }
    }

    // Inward patients who were admitted at any time in the range
    const iq = await pool.query(
      `SELECT i.*,
              COALESCE((SELECT SUM(x.amount) FROM ipd_bill_items x WHERE x.inward_id = i.id), 0) AS bill_total,
              COALESCE((SELECT SUM(CASE WHEN p.kind = 'refund' THEN -p.amount ELSE p.amount END) FROM ipd_payments p WHERE p.inward_id = i.id), 0) AS paid_net
         FROM inward_patients i
        WHERE i.hospital_id = $1
          AND (i.admitted_at AT TIME ZONE 'Asia/Kolkata')::date <= $3::date
          AND (i.discharged_at IS NULL OR (i.discharged_at AT TIME ZONE 'Asia/Kolkata')::date >= $2::date)
        ORDER BY i.admitted_at
        LIMIT 50000`,
      [hospitalId, range.from, range.to]
    );
    const inward = iq.rows;
    const irx = {};
    if (inward.length) {
      const pq = await pool.query(
        `SELECT inward_id, items, notes, status FROM prescriptions
          WHERE inward_id = ANY($1::text[]) ORDER BY created_at`,
        [inward.map((i) => i.id)]
      );
      for (const p of pq.rows) {
        const o = irx[p.inward_id] || (irx[p.inward_id] = { meds: [], notes: [] });
        const m = meds(p.items);
        if (m) o.meds.push(m);
        if (p.notes) o.notes.push(String(p.notes));
      }
    }

    if (!bookings.length && !inward.length) {
      return res.status(404).json({ error: "No patient records found for this period." });
    }

    const wb = new ExcelJS.Workbook();
    const count = (s) => bookings.filter((b) => b.status === s).length;
    sheet(wb, "Summary", [["Item", "k", 36], ["Value", "v", 22]], [
      { k: "From", v: range.from },
      { k: "To", v: range.to },
      { k: "Outpatient visits (all)", v: bookings.length },
      { k: "Completed", v: count("completed") },
      { k: "Confirmed", v: count("confirmed") },
      { k: "Unvisited", v: count("unvisited") },
      { k: "Cancelled", v: count("cancelled") },
      { k: "Inward patients in this period", v: inward.length },
    ]);

    sheet(wb, "Outpatient Visits", [
      ["Date", "date", 12], ["Session", "session", 11], ["Token", "token", 8], ["UHID", "uhid", 12],
      ["Patient", "name", 24], ["Age", "age", 6], ["Gender", "gender", 10], ["Phone", "phone", 15], ["Area", "area", 16],
      ["Doctor", "doctor", 22], ["Status", "status", 12], ["Consultation Payment", "pay", 14],
      ["Complaint / Reason", "complaint", 34], ["Closed Reason", "close", 20],
      ["Medicines Prescribed", "meds", 60], ["Prescription Notes", "notes", 40],
      ["Pharmacy Status", "rxstatus", 16], ["Pharmacy Bill (Rs)", "bill", 16], ["Booked At", "created", 22],
    ], bookings.map((b) => {
      const o = rx[b.id] || { meds: [], notes: [], status: [], bill: 0 };
      return {
        date: b.date, session: b.session, token: b.token_number, uhid: b.uhid || "",
        name: b.patient_name, age: b.patient_age == null ? "" : b.patient_age, gender: b.patient_gender || "",
        phone: b.phone || "", area: b.patient_area || "",
        doctor: b.doctor_name, status: b.status, pay: Number(b.payment_done) === 1 ? "Paid" : "Unpaid",
        complaint: b.complaint || "", close: b.close_reason || "",
        meds: o.meds.join(" | "), notes: o.notes.join(" | "),
        rxstatus: o.status.join(", "), bill: o.bill, created: ist(b.created_at),
      };
    }));

    sheet(wb, "Inward Patients", [
      ["UHID", "uhid", 12], ["Patient", "name", 24], ["Age", "age", 6], ["Gender", "gender", 10], ["Phone", "phone", 15],
      ["Ward", "ward", 16], ["Bed", "bed", 10], ["Doctor", "doctor", 22], ["Diagnosis", "dx", 34],
      ["Status", "status", 12], ["Admitted At", "adm", 22], ["Discharged At", "dis", 22],
      ["Medicines Prescribed", "meds", 60], ["Prescription Notes", "rxnotes", 40], ["Admission Notes", "notes", 34],
      ["Bill Items Total (Rs)", "bill", 18], ["Paid, net of refunds (Rs)", "paid", 22],
    ], inward.map((i) => {
      const o = irx[i.id] || { meds: [], notes: [] };
      return {
        uhid: i.uhid || "", name: i.patient_name, age: i.age == null ? "" : i.age, gender: i.gender || "", phone: i.phone || "",
        ward: i.ward || "", bed: i.bed_number || "", doctor: i.admitting_doctor_name || "", dx: i.diagnosis || "",
        status: i.status, adm: ist(i.admitted_at), dis: ist(i.discharged_at),
        meds: o.meds.join(" | "), rxnotes: o.notes.join(" | "), notes: i.notes || "",
        bill: Number(i.bill_total) || 0, paid: Number(i.paid_net) || 0,
      };
    }));

    await send(res, wb, "patients_" + range.from + "_to_" + range.to + ".xlsx");
  } catch (err) {
    console.error("[range-export/patients]", err.message);
    if (!res.headersSent) res.status(500).json({ error: "Could not build the Excel file: " + err.message });
  }
});

// GET /api/hospital-range-export/lab?from=YYYY-MM-DD&to=YYYY-MM-DD
router.get("/lab", requireAuth, requireAnyPerm("lab", "billing"), async (req, res) => {
  try {
    const hospitalId = hospitalOf(req);
    if (!hospitalId) return res.status(400).json({ error: "hospitalId is required" });
    const range = readRange(req, res);
    if (!range) return;
    const q = await pool.query(
      `SELECT * FROM hospital_lab_orders
        WHERE hospital_id = $1
          AND (ordered_at AT TIME ZONE 'Asia/Kolkata')::date >= $2::date
          AND (ordered_at AT TIME ZONE 'Asia/Kolkata')::date <= $3::date
        ORDER BY ordered_at
        LIMIT 50000`,
      [hospitalId, range.from, range.to]
    );
    if (!q.rows.length) return res.status(404).json({ error: "No lab orders found for this period." });
    const wb = new ExcelJS.Workbook();
    sheet(wb, "Lab Orders", [
      ["Ordered At", "ordered", 22], ["Patient", "name", 24], ["Test", "test", 26], ["Doctor", "doctor", 22],
      ["Status", "status", 16], ["Priority", "priority", 10], ["Amount (Rs)", "amount", 14],
      ["Result", "result", 24], ["Notes", "notes", 34], ["Last Updated", "updated", 22],
    ], q.rows.map((o) => ({
      ordered: ist(o.ordered_at), name: o.patient_name, test: o.test_name, doctor: o.doctor_name || "",
      status: o.status, priority: o.priority, amount: o.amount == null ? "" : Number(o.amount),
      result: o.result_value || "", notes: o.notes || "", updated: ist(o.updated_at),
    })));
    await send(res, wb, "lab_" + range.from + "_to_" + range.to + ".xlsx");
  } catch (err) {
    console.error("[range-export/lab]", err.message);
    if (!res.headersSent) res.status(500).json({ error: "Could not build the Excel file: " + err.message });
  }
});

function istDay(v) {
  const d = new Date(v);
  return isNaN(d.getTime()) ? "" : new Date(d.getTime() + 19800000).toISOString().slice(0, 10);
}

function eachDay(from, to) {
  const out = [];
  for (let t = new Date(from + "T00:00:00Z").getTime(), end = new Date(to + "T00:00:00Z").getTime(); t <= end; t += 86400000) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

// GET /api/hospital-range-export/revenue?from=YYYY-MM-DD&to=YYYY-MM-DD
// Same four sources as the Billing page: consultations, laboratory, pharmacy, inward (IPD) collections.
router.get("/revenue", requireAuth, requireAnyPerm("revenue", "billing"), async (req, res) => {
  try {
    const hospitalId = hospitalOf(req);
    if (!hospitalId) return res.status(400).json({ error: "hospitalId is required" });
    const range = readRange(req, res);
    if (!range) return;
    const p = [hospitalId, range.from, range.to];

    const cons = (await pool.query(
      `SELECT b.date, b.session, b.token_number, b.patient_name, b.doctor_name, b.payment_done, b.fee_mode,
              COALESCE(d.doctor_fee, 0) AS fee
         FROM bookings b JOIN doctors d ON d.id = b.doctor_id
        WHERE d.hospital_id = $1 AND b.status = 'completed' AND b.date >= $2 AND b.date <= $3
        ORDER BY b.date, b.session, b.token_number
        LIMIT 50000`, p)).rows;

    const lab = (await pool.query(
      `SELECT o.ordered_at, o.patient_name, o.test_name, o.doctor_name,
              COALESCE(NULLIF(t.price, 0), o.amount, 0) AS price
         FROM hospital_lab_orders o LEFT JOIN hospital_lab_tests t ON t.id = o.test_id
        WHERE o.hospital_id = $1 AND o.status = 'report_ready'
          AND (o.ordered_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $2::date AND $3::date
        ORDER BY o.ordered_at
        LIMIT 50000`, p)).rows;

    const pharm = (await pool.query(
      `SELECT x.handed_over_at, COALESCE(b.patient_name, '') AS patient_name, x.bill_amount, x.tablets_sold,
              lower(COALESCE(x.payment_mode, 'cash')) AS mode
         FROM prescriptions x LEFT JOIN bookings b ON b.id = x.booking_id
        WHERE x.hospital_id = $1 AND x.status = 'handed_over' AND x.handed_over_at IS NOT NULL AND x.ip_billed = false
          AND (x.handed_over_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $2::date AND $3::date
        ORDER BY x.handed_over_at
        LIMIT 50000`, p)).rows;

    const ipd = (await pool.query(
      `SELECT y.created_at, y.kind, y.mode, y.amount, y.note,
              COALESCE(i.patient_name, '') AS patient_name, COALESCE(to_jsonb(i)->>'uhid', (SELECT u.uhid::text FROM users u WHERE u.id::text = to_jsonb(i)->>'patient_id'), '') AS uhid
         FROM ipd_payments y LEFT JOIN inward_patients i ON i.id = y.inward_id
        WHERE y.hospital_id = $1
          AND (y.created_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $2::date AND $3::date
        ORDER BY y.created_at
        LIMIT 50000`, p)).rows;

    if (!cons.length && !lab.length && !pharm.length && !ipd.length) {
      return res.status(404).json({ error: "No revenue found for this period." });
    }

    const num = (v) => Number(v) || 0;
    const ipdNet = (r) => (r.kind === "refund" ? -num(r.amount) : num(r.amount));
    const daily = {};
    for (const d of eachDay(range.from, range.to)) daily[d] = { date: d, cons: 0, lab: 0, pharm: 0, ipd: 0, total: 0 };
    const bump = (d, k, n) => { if (daily[d]) { daily[d][k] += n; daily[d].total += n; } };
    for (const r of cons) bump(String(r.date).slice(0, 10), "cons", num(r.fee));
    for (const r of lab) bump(istDay(r.ordered_at), "lab", num(r.price));
    for (const r of pharm) bump(istDay(r.handed_over_at), "pharm", num(r.bill_amount));
    for (const r of ipd) bump(istDay(r.created_at), "ipd", ipdNet(r));

    const tCons = cons.reduce((s, r) => s + num(r.fee), 0);
    const tLab = lab.reduce((s, r) => s + num(r.price), 0);
    const tPharm = pharm.reduce((s, r) => s + num(r.bill_amount), 0);
    const tIpd = ipd.reduce((s, r) => s + ipdNet(r), 0);

    const wb = new ExcelJS.Workbook();
    const lostVisits = (await pool.query(
      `SELECT b.doctor_name, COALESCE(d.doctor_fee, 0) AS fee
         FROM bookings b JOIN doctors d ON d.id = b.doctor_id
        WHERE d.hospital_id = $1 AND b.status IN ('cancelled', 'unvisited') AND b.date >= $2 AND b.date <= $3`, p)).rows;
    const lostLab = (await pool.query(
      `SELECT o.test_name, COALESCE(NULLIF(t.price, 0), o.amount, 0) AS price
         FROM hospital_lab_orders o LEFT JOIN hospital_lab_tests t ON t.id = o.test_id
        WHERE o.hospital_id = $1 AND o.status = 'cancelled'
          AND (o.ordered_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $2::date AND $3::date`, p)).rows;

    const paid = cons.filter((r) => Number(r.payment_done) === 1).reduce((s, r) => s + num(r.fee), 0);
    const lost = lostVisits.reduce((s, r) => s + num(r.fee), 0) + lostLab.reduce((s, r) => s + num(r.price), 0);
    const line = (k, v, how) => ({ k, v, how });
    const summary = sheet(wb, "Summary", [["Item", "k", 34], ["Amount (Rs)", "v", 18], ["What this means", "how", 70]], [
      line("From", range.from, ""),
      line("To", range.to, ""),
      line("Consultation revenue", tCons, cons.length + " completed visits x doctor fee"),
      line("Laboratory revenue", tLab, lab.length + " lab reports ready x test price"),
      line("Pharmacy revenue", tPharm, pharm.length + " prescriptions handed over (outpatients)"),
      line("Inward (IPD) collections", tIpd, "Money received from inpatients minus refunds"),
      line("GRAND TOTAL REVENUE", tCons + tLab + tPharm + tIpd, "Consultation + Laboratory + Pharmacy + Inward"),
      line("Consultation fees paid", paid, "Included in consultation revenue"),
      line("Consultation fees unpaid", tCons - paid, "Included in consultation revenue, not yet marked paid"),
      line("Lost revenue", lost, lostVisits.length + " cancelled/not visited bookings and " + lostLab.length + " cancelled lab orders (not in total)"),
    ]);
    summary.getRow(8).font = { bold: true };

    const group = (list, key, init, add) => {
      const m = new Map();
      for (const r of list) {
        const k = r[key] || "Unknown";
        if (!m.has(k)) m.set(k, init(k, r));
        add(m.get(k), r);
      }
      return m;
    };
    const doc = (name, r) => ({ name, fee: num(r.fee), visits: 0, total: 0, paid: 0, unpaid: 0, lostN: 0, lost: 0 });
    const docs = group(cons, "doctor_name", doc, (o, r) => {
      o.visits++; o.total += num(r.fee);
      o[Number(r.payment_done) === 1 ? "paid" : "unpaid"] += num(r.fee);
    });
    for (const r of lostVisits) {
      const k = r.doctor_name || "Unknown";
      if (!docs.has(k)) docs.set(k, doc(k, r));
      docs.get(k).lostN++; docs.get(k).lost += num(r.fee);
    }
    sheet(wb, "By Doctor", [
      ["Doctor", "name", 24], ["Fee per visit", "fee", 14], ["Visits completed", "visits", 17], ["Total (Rs)", "total", 14],
      ["Paid (Rs)", "paid", 14], ["Unpaid (Rs)", "unpaid", 14], ["Lost visits", "lostN", 12], ["Lost (Rs)", "lost", 14],
    ], [...docs.values()]);

    const test = (name, r) => ({ name, done: 0, total: 0, cancelled: 0, lost: 0 });
    const tests = group(lab, "test_name", test, (o, r) => { o.done++; o.total += num(r.price); });
    for (const r of lostLab) {
      const k = r.test_name || "Unknown";
      if (!tests.has(k)) tests.set(k, test(k, r));
      tests.get(k).cancelled++; tests.get(k).lost += num(r.price);
    }
    sheet(wb, "By Lab Test", [
      ["Lab test", "name", 30], ["Reports done", "done", 14], ["Total (Rs)", "total", 14],
      ["Cancelled", "cancelled", 12], ["Lost (Rs)", "lost", 14],
    ], [...tests.values()]);

    sheet(wb, "Daily Revenue", [
      ["Date", "date", 12], ["Consultation (Rs)", "cons", 18], ["Laboratory (Rs)", "lab", 16],
      ["Pharmacy (Rs)", "pharm", 16], ["Inward (Rs)", "ipd", 14], ["Total (Rs)", "total", 14],
    ], Object.values(daily));

    sheet(wb, "Consultations", [
      ["Date", "date", 12], ["Session", "session", 11], ["Token", "token", 8], ["Patient", "name", 24],
      ["Doctor", "doctor", 22], ["Fee (Rs)", "fee", 12], ["Payment", "pay", 10], ["Mode", "mode", 12],
    ], cons.map((r) => ({
      date: r.date, session: r.session, token: r.token_number, name: r.patient_name, doctor: r.doctor_name,
      fee: num(r.fee), pay: Number(r.payment_done) === 1 ? "Paid" : "Unpaid", mode: r.fee_mode || "",
    })));

    sheet(wb, "Laboratory", [
      ["Ordered At", "at", 22], ["Patient", "name", 24], ["Test", "test", 26], ["Doctor", "doctor", 22], ["Amount (Rs)", "amt", 14],
    ], lab.map((r) => ({ at: ist(r.ordered_at), name: r.patient_name, test: r.test_name, doctor: r.doctor_name || "", amt: num(r.price) })));

    sheet(wb, "Pharmacy", [
      ["Handed Over At", "at", 22], ["Patient", "name", 24], ["Tablets", "tabs", 10], ["Mode", "mode", 12], ["Amount (Rs)", "amt", 14],
    ], pharm.map((r) => ({ at: ist(r.handed_over_at), name: r.patient_name, tabs: num(r.tablets_sold), mode: r.mode, amt: num(r.bill_amount) })));

    sheet(wb, "Inward Payments", [
      ["Date", "at", 22], ["UHID", "uhid", 12], ["Patient", "name", 24], ["Type", "kind", 10], ["Mode", "mode", 12],
      ["Amount (Rs)", "amt", 14], ["Note", "note", 34],
    ], ipd.map((r) => ({ at: ist(r.created_at), uhid: r.uhid, name: r.patient_name, kind: r.kind, mode: r.mode || "", amt: ipdNet(r), note: r.note || "" })));

    wb.eachSheet((ws) => {
      ws.getRow(1).eachCell((c) => {
        c.font = { bold: true, color: { argb: "FFFFFFFF" } };
        c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1F4E78" } };
      });
      const money = [];
      ws.columns.forEach((c, i) => { if (String(c.header).includes("(Rs)")) { c.numFmt = "#,##0.00"; money.push(i + 1); } });
      if (ws.name === "Summary" || ws.rowCount < 2) return;
      const last = ws.rowCount;
      const total = ws.addRow([]);
      total.getCell(1).value = "TOTAL";
      for (const n of money) {
        let sum = 0;
        for (let r = 2; r <= last; r++) sum += Number(ws.getRow(r).getCell(n).value) || 0;
        total.getCell(n).value = Math.round(sum * 100) / 100;
      }
      total.font = { bold: true };
    });

    await send(res, wb, "revenue_" + range.from + "_to_" + range.to + ".xlsx");
  } catch (err) {
    console.error("[range-export/revenue]", err.message);
    if (!res.headersSent) res.status(500).json({ error: "Could not build the Excel file: " + err.message });
  }
});

// GET /api/hospital-range-export/attendance?from=YYYY-MM-DD&to=YYYY-MM-DD
router.get("/attendance", requireAuth, requireAnyPerm("attendance", "hr"), async (req, res) => {
  try {
    const hospitalId = hospitalOf(req);
    if (!hospitalId) return res.status(400).json({ error: "hospitalId is required" });
    const range = readRange(req, res);
    if (!range) return;
    const p = [hospitalId, range.from, range.to];

    const staff = (await pool.query(
      `SELECT s.id, s.name, s.role, s.department
         FROM hospital_staff s
        WHERE s.hospital_id = $1 AND s.removed_at IS NULL AND s.is_active = 1
        ORDER BY s.role, s.name`, [hospitalId])).rows;

    const recs = (await pool.query(
      `SELECT a.attendance_date::text AS day, s.id, s.name, s.role, s.department, a.status
         FROM staff_attendance a JOIN hospital_staff s ON s.id = a.staff_id
        WHERE a.hospital_id = $1 AND a.attendance_date >= $2 AND a.attendance_date <= $3
        ORDER BY s.role, s.name
        LIMIT 100000`, p)).rows;

    if (!recs.length) return res.status(404).json({ error: "No attendance marked for this period." });

    // One row per staff ID, one column per date
    const people = new Map();
    for (const r of [...staff, ...recs]) {
      if (!people.has(r.id)) people.set(r.id, { name: r.name, role: r.role, dept: r.department || "", total: 0 });
    }
    const MARK = { present: "\u2713", absent: "\u2717", leave: "\u2717", half_day: "\u00bd" };
    for (const r of recs) {
      const row = people.get(r.id);
      row[r.day.slice(0, 10)] = MARK[r.status] || r.status;
      row.total += r.status === "present" ? 1 : r.status === "half_day" ? 0.5 : 0;
    }
    const days = eachDay(range.from, range.to);
    const rows = [...people.values()].map((row) => {
      for (const d of days) if (!row[d]) row[d] = "-";
      return row;
    });

    const wb = new ExcelJS.Workbook();
    const ws = sheet(wb, "Attendance", [
      ["Staff", "name", 26], ["Role", "role", 16], ["Department", "dept", 18],
      ...days.map((d) => [d.slice(8) + "-" + d.slice(5, 7), d, 7]),
      ["Days Present", "total", 14],
    ], rows);
    ws.views = [{ state: "frozen", xSplit: 1, ySplit: 1 }];
    const COLOR = { "\u2713": "FF15803D", "\u2717": "FFDC2626", "\u00bd": "FFD97706" };
    ws.eachRow((row) => row.eachCell((c, n) => {
      if (n <= 3) return;
      c.alignment = { horizontal: "center" };
      if (COLOR[c.value]) c.font = { bold: true, color: { argb: COLOR[c.value] } };
    }));
    ws.addRow([]);
    ws.addRow(["\u2713 = Present"]);
    ws.addRow(["\u2717 = Absent or leave"]);
    ws.addRow(["\u00bd = Half day (counts as 0.5)"]);
    ws.addRow(["- = Not marked"]);

    await send(res, wb, "attendance_" + range.from + "_to_" + range.to + ".xlsx");
  } catch (err) {
    console.error("[range-export/attendance]", err.message);
    if (!res.headersSent) res.status(500).json({ error: "Could not build the Excel file: " + err.message });
  }
});

module.exports = router;
