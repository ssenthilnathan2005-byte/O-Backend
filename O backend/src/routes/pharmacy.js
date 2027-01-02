const express = require("express");
const router = express.Router();
const { v4: uuidv4 } = require("uuid");
const { pool } = require("../db/init");
const { syncPassword } = require("../services/passwordSync");
const { broadcast } = require("../services/ws");
const { requireAuth, requireAdmin, requireAdminOrHospitalAdmin } = require("../middleware/auth");
const { requireAnyPerm } = require("./permissions");

const { randomBytes } = require("crypto");
const { issueCode } = require("../services/loginCodes");
const bcrypt = require("bcrypt");

pool.query("ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS dispensed_items TEXT")
  .catch(err => console.warn("[pharmacy] migration:", err.message));
pool.query("ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS manual_items TEXT").catch(err => console.warn("[pharmacy] migration:", err.message));
pool.query("ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS ip_billed BOOLEAN NOT NULL DEFAULT false").catch(() => {}); pool.query("ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS bill_amount NUMERIC(12,2)")
  .then(() => pool.query("ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS tablets_sold INTEGER"))
  .then(() => pool.query("CREATE INDEX IF NOT EXISTS idx_prescriptions_handed_over ON prescriptions(hospital_id, handed_over_at)"))
  .catch(err => console.warn("[pharmacy] revenue migration:", err.message));

// Sequential bill numbers: one counter per hospital (1, 2, 3...), saved on the prescription
async function billNoMigration() {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS bill_no INTEGER");
    await c.query("CREATE TABLE IF NOT EXISTS pharmacy_bill_counters (hospital_id TEXT PRIMARY KEY, last_no INTEGER NOT NULL DEFAULT 0)");
    await c.query("LOCK TABLE prescriptions IN SHARE ROW EXCLUSIVE MODE");
    // Number existing bills that have no number yet, oldest first, continuing after any existing numbers
    await c.query(
      "UPDATE prescriptions p SET bill_no = n.rn + COALESCE(m.mx, 0) " +
      "FROM (SELECT id, hospital_id, ROW_NUMBER() OVER (PARTITION BY hospital_id ORDER BY handed_over_at ASC NULLS LAST, id ASC) AS rn " +
      "      FROM prescriptions WHERE status = 'handed_over' AND bill_no IS NULL) n " +
      "LEFT JOIN (SELECT hospital_id, MAX(bill_no) AS mx FROM prescriptions WHERE bill_no IS NOT NULL GROUP BY hospital_id) m " +
      "  ON m.hospital_id = n.hospital_id " +
      "WHERE p.id = n.id");
    await c.query(
      "INSERT INTO pharmacy_bill_counters (hospital_id, last_no) " +
      "SELECT hospital_id, MAX(bill_no) FROM prescriptions WHERE bill_no IS NOT NULL GROUP BY hospital_id " +
      "ON CONFLICT (hospital_id) DO UPDATE SET last_no = GREATEST(pharmacy_bill_counters.last_no, EXCLUDED.last_no)");
    await c.query("CREATE UNIQUE INDEX IF NOT EXISTS uq_prescriptions_bill_no ON prescriptions (hospital_id, bill_no) WHERE bill_no IS NOT NULL");
    await c.query("COMMIT");
  } catch (e) {
    try { await c.query("ROLLBACK"); } catch (_) {}
    throw e;
  } finally { c.release(); }
}
const billReady = billNoMigration();
billReady.catch(err => console.warn("[pharmacy] bill number migration:", err.message));

// Anything that is not a tablet is dispensed as 1 pack (bottle / vial / tube / inhaler), never multiplied by dose x days.
function isPackagedItem(item) {
  const f = String(item.form || "").toLowerCase();
  if (f) return f !== "tablet" && f !== "other";
  const t = " " + String(item.name || "").toLowerCase() + " ";
  if (/\b(syrup|syp|tonic|suspension|solution|linctus|mixture|liquid|elixir|drops?|ointment|cream|gel|lotion|spray|inhaler|injection|inj|vial|ampoule|insulin)\b/.test(t)) return true;
  return /\d\s*mls?\b/i.test(item.dosage || "") && !/tablet|capsule/i.test(item.dosage || "");
}

// tablets needed = tablets per dose x doses per day x days
function suggestQty(item) {
  if (Number(item.quantity) > 0) return Math.round(Number(item.quantity)); // doctor's dispensing quantity wins
  if (isPackagedItem(item)) return 1; // liquids, drops, creams, injections, sprays: 1 pack
  const dm = /([\d.]+)\s*(tablet|capsule)/i.exec(item.dosage || "");
  const perDose = dm ? parseFloat(dm[1]) : 1;
  const times = ["Morning", "Afternoon", "Evening"].filter(t => (item.instructions || "").includes(t)).length || 1;
  const du = /([\d.]+)\s*(day|week)/i.exec(item.duration || "");
  const days = du ? Math.ceil(parseFloat(du[1]) * (du[2].toLowerCase() === "week" ? 7 : 1)) : 1;
  return Math.max(1, Math.ceil(perDose * times * days));
}

// Tablets and capsules are counted one by one. Every other medicine (syrup, drops, ointment, injection ...) is sold in whole packs.
function isWholePack(row) {
  const c = String((row && row.med_category) || '').trim();
  return !!c && c !== 'Tablet' && c !== 'Capsule';
}

function requirePharmacyOrAdmin(req, res, next) {
  requireAuth(req, res, () => {
    if (req.user.role !== "pharmacy" && req.user.role !== "admin")
      return res.status(403).json({ error: "Pharmacy or admin access required" });
    next();
  });
}


// ── POST create prescription (doctor) ────────────────────────────────────────
router.post("/", requireAuth, async (req, res) => {
  try {
    if (req.user.role !== "doctor" && req.user.role !== "admin")
      return res.status(403).json({ error: "Only doctors can create prescriptions" });
    const own = await pool.query("SELECT b.patient_id, b.patient_name, b.doctor_id, COALESCE(b.doctor_name, d.name) AS doctor_name, d.hospital_id, h.name AS hospital_name FROM bookings b JOIN doctors d ON d.id=b.doctor_id JOIN hospitals h ON h.id=d.hospital_id WHERE b.id=$1", [String(req.body.bookingId || "")]);
    const bk = own.rows[0];
    if (!bk) return res.status(404).json({ error: "Booking not found" });
    if (req.user.role === "doctor" && bk.doctor_id !== req.user.doctorId) return res.status(403).json({ error: "This booking is not yours" });
    Object.assign(req.body, { doctorId: bk.doctor_id, doctorName: bk.doctor_name, patientId: bk.patient_id, patientName: bk.patient_name || "Walk-in", hospitalId: bk.hospital_id, hospitalName: bk.hospital_name });
    const { bookingId, doctorId, doctorName, patientId, patientName,
            hospitalId, hospitalName, items = [], notes = "" } = req.body;
    const diagnosis = typeof req.body.diagnosis === "string" ? (req.body.diagnosis.trim().slice(0, 500) || null) : null;
    const diagnosisCode = typeof req.body.diagnosisCode === "string" ? (req.body.diagnosisCode.trim().slice(0, 50) || null) : null;
    if (!bookingId || !doctorId || !hospitalId)
      return res.status(400).json({ error: "bookingId, doctorId, hospitalId required" });
    // Doctor Login prescriptions are always OP. IP prescriptions come only from Nurse Login (Beds & Wards) via POST /inward/:inwardId.
    const patientType = "OP", inwardId = null;
    const id = "rx_" + Date.now() + "_" + Math.random().toString(36).substring(2, 8);
    const { rows } = await pool.query(
      `INSERT INTO prescriptions
        (id, booking_id, doctor_id, doctor_name, patient_id, patient_name,
         hospital_id, hospital_name, items, notes, status, diagnosis, diagnosis_code, patient_type, inward_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'pending',$11,$12,$13,$14)
       RETURNING *`,
      [id, bookingId, doctorId, doctorName || "", patientId || "", patientName || "",
       hospitalId, hospitalName || "", JSON.stringify(items), notes, diagnosis, diagnosisCode, patientType, inwardId]
    );
    // Notify patient via WebSocket — same room used for status updates,
    // so the app can toast + redirect the moment a new prescription lands.
    try {
      broadcast(`patient_${rows[0].patient_id}`, {
        type: "prescription_created",
        prescriptionId: rows[0].id,
        status: rows[0].status,
        patientId: rows[0].patient_id,
        doctorName: rows[0].doctor_name,
      });
    } catch (_) {}
    const created = { ...rows[0], items: JSON.parse(rows[0].items || "[]") };
    try {
      broadcast(`patient_${created.patient_id}`, {
        type: "prescription_created",
        prescriptionId: created.id,
        doctorName: created.doctor_name,
        patientId: created.patient_id,
      });
    } catch (_) {}
    res.status(201).json(created);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


// ── GET my prescriptions (patient) ───────────────────────────────────────────
// ── Inpatient prescriptions (Nurse Console / Beds & Wards) ──────────────────
router.get("/inward/:inwardId", requireAuth, requireAnyPerm("beds_wards", "ipd_patient_ops", "vitals", "all_patients"), async (req, res) => {
  try {
    const hospitalId = req.user.role === "admin" ? req.query.hospitalId : req.user.hospitalId;
    const { rows } = await pool.query(
      "SELECT * FROM prescriptions WHERE inward_id=$1 AND hospital_id=$2 ORDER BY created_at DESC",
      [req.params.inwardId, hospitalId]
    );
    res.json(rows.map(r => ({ ...r, items: JSON.parse(r.items || "[]") })));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post("/inward/:inwardId", requireAuth, requireAnyPerm("beds_wards", "ipd_patient_ops"), async (req, res) => {
  try {
    const hospitalId = req.user.role === "admin" ? req.body.hospitalId : req.user.hospitalId;
    if (!hospitalId) return res.status(400).json({ error: "hospitalId required" });
    const { doctorId, doctorName, items, notes = "" } = req.body;
    const diagnosisCode = typeof req.body.diagnosisCode === "string" ? (req.body.diagnosisCode.trim().slice(0, 50) || null) : null;
    const diagnosis = typeof req.body.diagnosis === "string" ? (req.body.diagnosis.trim().slice(0, 500) || null) : null;
    if (!doctorName || !String(doctorName).trim()) return res.status(400).json({ error: "Prescribing doctor is required" });
    if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: "Add at least one medicine" });

    const ipq = await pool.query(
      "SELECT * FROM inward_patients WHERE id=$1 AND hospital_id=$2 AND status='admitted'",
      [req.params.inwardId, hospitalId]
    );
    if (!ipq.rows.length) return res.status(404).json({ error: "Admitted patient not found" });
    const p = ipq.rows[0];

    const hq = await pool.query("SELECT name FROM hospitals WHERE id=$1", [hospitalId]);
    const hospitalName = (hq.rows[0] && hq.rows[0].name) || "";

    // link to the registered patient account (by phone) so it shows in Patient Login
    let patientId = p.patient_user_id || null;
    const ph = String(p.phone || "").replace(/\D/g, "").slice(-10);
    if (!patientId && ph.length === 10) {
      const uq = await pool.query(
        "SELECT id FROM users WHERE role='patient' AND RIGHT(regexp_replace(COALESCE(phone,''), '\\D', '', 'g'), 10)=$1 LIMIT 1",
        [ph]
      );
      if (uq.rows.length) patientId = uq.rows[0].id;
    }

    const id = "rx_" + Date.now() + "_" + Math.random().toString(36).substring(2, 8);
    const { rows } = await pool.query(
      `INSERT INTO prescriptions
        (id, booking_id, doctor_id, doctor_name, patient_id, patient_name,
         hospital_id, hospital_name, items, notes, status, diagnosis, diagnosis_code, patient_type, inward_id)
       VALUES ($1,NULL,(SELECT id FROM doctors WHERE id=$2 AND hospital_id=$6),$3,(SELECT id FROM users WHERE id=$4),$5,$6,$7,$8,$9,'pending',$10,$11,'IP',$12)
       RETURNING *`,
      [id, doctorId || null, String(doctorName).trim(), patientId, p.patient_name || "",
       hospitalId, hospitalName, JSON.stringify(items), notes, diagnosis, diagnosisCode, p.id]
    );
    const created = { ...rows[0], items: JSON.parse(rows[0].items || "[]") };
    if (patientId) {
      try {
        broadcast(`patient_${patientId}`, { type: "prescription_created", prescriptionId: created.id, doctorName: created.doctor_name, patientId });
      } catch (_) {}
    }
    res.status(201).json(created);
  } catch (err) { res.status(500).json({ error: err.message }); }
});
router.get("/my", requireAuth, async (req, res) => {
  try {
    const patientId = req.user.id;
    const { rows } = await pool.query(
      `SELECT * FROM prescriptions
        WHERE patient_id=$1
           OR inward_id IN (SELECT ip.id FROM inward_patients ip WHERE ip.patient_user_id=$1)
        ORDER BY created_at DESC`,
      [patientId]
    );
    res.json(rows.map(r => ({ ...r, items: JSON.parse(r.items || "[]") })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── PATCH patient confirms receipt (must already be handed_over) ───────────────────
router.patch("/my/:id/confirm", requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `UPDATE prescriptions
          SET patient_confirmed = 1, confirmed_at = NOW()
        WHERE id = $1 AND patient_id = $2 AND status = 'handed_over' AND patient_confirmed = 0
        RETURNING *`,
      [req.params.id, req.user.id]
    );
    if (!rows.length) {
      return res.status(409).json({ error: "Prescription not ready to confirm yet" });
    }
    const updated = { ...rows[0], items: JSON.parse(rows[0].items || "[]") };
    try {
      broadcast(`patient_${rows[0].patient_id}`, {
        type: "prescription_update",
        prescriptionId: rows[0].id,
        status: rows[0].status,
        patientId: rows[0].patient_id,
      });
    } catch (_) {}
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET prescriptions for this hospital ──────────────────────────────────────
router.get("/prescriptions", requirePharmacyOrAdmin, async (req, res) => {
  try {
    
    const hospitalId = req.user.role === "pharmacy" ? req.user.hospitalId : req.query.hospitalId;
    if (!hospitalId) return res.status(400).json({ error: "hospitalId required" });
    const { status } = req.query;
    let query = "SELECT * FROM prescriptions WHERE hospital_id=$1 AND NOT (patient_id IS NULL AND COALESCE(notes,'') LIKE 'Walk-in sale%')";
    const params = [hospitalId];
    if (status) { query += " AND status=$2"; params.push(status); }
    query += " ORDER BY created_at DESC LIMIT 100";
    const { rows } = await pool.query(query, params);
    res.json(rows.map(r => ({ ...r, items: JSON.parse(r.items || "[]") })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── PATCH prescription status ─────────────────────────────────────────────────
// ── GET medicine stock for this hospital (used by pharmacy dashboard) ───────
router.get("/stock", requirePharmacyOrAdmin, async (req, res) => {
  try {
    const hospitalId = req.user.role === "pharmacy" ? req.user.hospitalId : req.query.hospitalId;
    if (!hospitalId) return res.status(400).json({ error: "hospitalId required" });
    const { rows } = await pool.query(
      `SELECT id, name, unit, quantity, min_quantity, pack_size, purchase_price, selling_price, med_category, pack_unit
         FROM inventory_items WHERE hospital_id=$1 AND category='medicines' AND archived_at IS NULL ORDER BY name ASC`,
      [hospitalId]
    );
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── PATCH prescription status (deducts stock when packing) ───────────────────
const roundOffReady = pool.query("ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS round_off NUMERIC(10,2) NOT NULL DEFAULT 0").catch(e => console.warn("[pharmacy] round_off column:", e.message));
router.patch("/prescriptions/:id/status", requirePharmacyOrAdmin, async (req, res) => {
  const client = await pool.connect();
  try {
    const { status, dispense } = req.body;
    const allowed = ["packed", "ready", "handed_over"];
    if (!allowed.includes(status))
      return res.status(400).json({ error: "Invalid status. Use: packed, ready, handed_over" });

    await roundOffReady;
    await client.query("BEGIN");
    const lockParams = [req.params.id];
    let lockWhere = "id=$1";
    if (req.user.role !== "admin") { lockParams.push(req.user.hospitalId); lockWhere += " AND hospital_id=$2"; }
    const cur = await client.query(`SELECT * FROM prescriptions WHERE ${lockWhere} FOR UPDATE`, lockParams);
    if (!cur.rows.length) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Prescription not found" }); }
    const p = cur.rows[0];

    let dispensedJson = null;
    let billAmount = null;
    let tabletsSold = null;
    let manualJson = null;
    if (status === "packed") {
      if (p.status !== "pending") {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: "Prescription already packed" });
      }
      const items = JSON.parse(p.items || "[]");
      const lines = [];
      for (const d of Array.isArray(dispense) ? dispense : []) {
        if (!d || !d.inventoryItemId) continue;
        const idx = Number(d.index);
        const item = items[idx];
        if (!item) continue;
        const qty = Math.round(Number(d.quantity));
        if (!(qty > 0)) { await client.query("ROLLBACK"); return res.status(400).json({ error: `Invalid quantity for ${item.name}` }); }

        const inv = await client.query(
          "SELECT * FROM inventory_items WHERE id=$1 AND hospital_id=$2 FOR UPDATE",
          [d.inventoryItemId, p.hospital_id]
        );
        if (!inv.rows.length) { await client.query("ROLLBACK"); return res.status(404).json({ error: `Stock item not found for ${item.name}` }); }
        const row = inv.rows[0];
        const packSize = Number(row.pack_size) || 1;
        const units = Math.round((qty / packSize) * 1000) / 1000;
        if (isWholePack(row) && qty % packSize !== 0) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: row.name + ' is dispensed in whole ' + (row.pack_unit || 'bottle') + 's only. Enter a whole number of ' + (row.pack_unit || 'bottle') + 's.' });
        }
        if (Math.round(Number(row.quantity) * packSize) < qty) {
          await client.query("ROLLBACK");
          return res.status(409).json({ error: `Not enough stock for ${row.name}: available ${Math.round(Number(row.quantity) * packSize)}, needed ${qty}` });
        }
        const suggested = suggestQty(item);
        const reduced = qty < suggested;
        const reason = `Dispensed ${qty} to ${p.patient_name} (Rx ${p.id})` +
          (reduced ? ` - reduced from ${suggested}${d.reason ? ": " + d.reason : ""}` : "");
        const { takeFromBatches } = require("../services/batches");
        const usedBatches = await takeFromBatches(client, row.id, qty);
        await client.query("UPDATE inventory_items SET quantity=GREATEST(quantity-$1,0), updated_at=now() WHERE id=$2", [units, row.id]);
        await client.query(
          `INSERT INTO inventory_transactions (id, hospital_id, item_id, type, quantity, reason, created_by)
           VALUES ($1,$2,$3,'out',$4,$5,$6)`,
          [`invtx_${randomBytes(5).toString("hex")}`, p.hospital_id, row.id, units, reason, req.user.pharmacyStaffId || req.user.id || null]
        );
        lines.push({ index: idx, name: item.name, inventoryItemId: row.id, inventoryName: row.name,
                     tablets: qty, suggested, reduced, reason: d.reason || null, units, batches: usedBatches,
                     unitPrice: (d.unitPrice != null && d.unitPrice !== "" && Number(d.unitPrice) >= 0)
                       ? Math.round(Number(d.unitPrice) * 10000) / 10000
                       : undefined });
      }
      dispensedJson = JSON.stringify(lines);
    }

    if (status === "handed_over") {
      if (p.status !== "ready") {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: "Prescription must be Ready for Pickup before hand over" });
      }
      let lines = [];
      try { lines = p.dispensed_items ? JSON.parse(p.dispensed_items) : []; } catch (_) {}
      const bm = String(req.body.billingMode || "").toUpperCase(); if (bm !== "COUNTER" && bm !== "IP_BILL") { await client.query("ROLLBACK"); return res.status(400).json({ error: "Choose how this is billed: Paid at Pharmacy Counter or Charge to IP Main Bill" }); } if (bm === "COUNTER" && !["cash", "upi", "insurance"].includes(String(req.body.paymentMode || "").toLowerCase())) { await client.query("ROLLBACK"); return res.status(400).json({ error: "Select the payment mode collected at the counter" }); } req.body.chargeToIpBill = bm === "IP_BILL"; const rawAmt = req.body.billAmount;
      billAmount = (rawAmt === undefined || rawAmt === null || String(rawAmt).trim() === "")
        ? NaN : Math.round(Number(rawAmt) * 100) / 100;
      if (!Number.isFinite(billAmount) || billAmount < 0 || billAmount > 10000000) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "Enter the bill amount (0 or more) before marking as given" });
      }
      const adj = Array.isArray(req.body.handover) ? req.body.handover : [];
      let changed = false;
      for (const d of adj) {
        const line = lines[Number(d.line)];
        if (!line) continue;
        const given = Math.round(Number(d.quantity));
        if (!(given >= 0) || given > line.tablets) {
          await client.query("ROLLBACK");
          return res.status(400).json({ error: `Invalid hand over quantity for ${line.inventoryName}` });
        }
        if (given === line.tablets) continue;
        const inv = await client.query(
          "SELECT * FROM inventory_items WHERE id=$1 AND hospital_id=$2 FOR UPDATE",
          [line.inventoryItemId, p.hospital_id]
        );
        if (!inv.rows.length) continue;
        const row = inv.rows[0];
        const packSize = Number(row.pack_size) || 1;
        const back = line.tablets - given;
        if (isWholePack(row) && back % packSize !== 0) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: row.name + ': return whole ' + (row.pack_unit || 'bottle') + 's only.' });
        }
        const units = Math.round((back / packSize) * 1000) / 1000;
        const { returnToBatches } = require("../services/batches");
        await returnToBatches(client, row.id, back, line.batches);
        await client.query("UPDATE inventory_items SET quantity=quantity+$1, updated_at=now() WHERE id=$2", [units, row.id]);
        const why = d.reason ? ": " + d.reason : "";
        await client.query(
          `INSERT INTO inventory_transactions (id, hospital_id, item_id, type, quantity, reason, created_by)
           VALUES ($1,$2,$3,'in',$4,$5,$6)`,
          [`invtx_${randomBytes(5).toString("hex")}`, p.hospital_id, row.id, units,
           `Returned ${back} at hand over from ${p.patient_name} (Rx ${p.id}) - took ${given} of ${line.tablets}${why}`,
           req.user.pharmacyStaffId || req.user.id || null]
        );
        line.packedTablets = line.packedTablets ?? line.tablets;
        line.tablets = given;
        line.returned = back;
        line.handoverReason = d.reason || null;
        changed = true;
      }
      if (changed) dispensedJson = JSON.stringify(lines);
      tabletsSold = lines.reduce((s, l) => s + (Number(l.tablets) || 0), 0);
      let manualSum = 0;
      const manualClean = [];
      for (const m of (Array.isArray(req.body.manualItems) ? req.body.manualItems.slice(0, 50) : [])) {
        const name = String((m && m.name) || "").trim().slice(0, 200);
        const q = Number(m && m.quantity), pr = Number(m && m.unitPrice);
        if (!name || !(q > 0) || q > 100000 || !(pr >= 0) || pr > 10000000) continue;
        const amount = Math.round(q * pr * 100) / 100;
        manualClean.push({ name, quantity: q, unitPrice: pr, amount });
        manualSum += amount;
      }
      if (manualClean.length) manualJson = JSON.stringify(manualClean);
      if (lines.length && lines.every(l => l.unitPrice != null)) {
        let sum = 0;
        for (const l of lines) {
          l.amount = Math.round((Number(l.tablets) || 0) * Number(l.unitPrice) * 100) / 100;
          sum += l.amount;
        }
        billAmount = Math.round((sum + manualSum) * 100) / 100;
        dispensedJson = JSON.stringify(lines);
      }
        // Charge to the IP bill only when the pharmacist chose it. Same transaction as stock and status.
        if (req.body.chargeToIpBill === true) {
          if (!p.inward_id) { await client.query("ROLLBACK"); return res.status(400).json({ error: "This prescription is not linked to an admitted patient, so it cannot be charged to an IP bill." }); }
          const stayQ = await client.query("SELECT id FROM inward_patients WHERE id=$1 AND hospital_id=$2 AND status<>'discharged'", [p.inward_id, p.hospital_id]);
          if (!stayQ.rows.length) { await client.query("ROLLBACK"); return res.status(409).json({ error: "The patient is no longer admitted, so this cannot be charged to the IP bill. Collect payment at the counter instead." }); }
          const dup = await client.query("SELECT 1 FROM ipd_bill_items WHERE inward_id=$1 AND rx_id=$2 LIMIT 1", [p.inward_id, p.id]);
          if (!dup.rows.length) {
            const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
            const billLines = [];
            for (const l of lines) {
              const q = Number(l.tablets) || 0;
              if (!(q > 0)) continue;
              const up = l.unitPrice != null ? Number(l.unitPrice) : 0;
              billLines.push({ d: "Pharmacy: " + (l.inventoryName || l.name || "Medicine"), q, up: r2(up), a: l.amount != null ? r2(l.amount) : r2(q * up) });
            }
            for (const m of manualClean) billLines.push({ d: "Pharmacy: " + m.name, q: m.quantity, up: r2(m.unitPrice), a: r2(m.amount) });
            if (billAmount != null) {
              const diff = r2(billAmount - billLines.reduce((s, x) => s + x.a, 0));
              if (Math.abs(diff) >= 0.01) billLines.push({ d: "Pharmacy adjustment (discount / tax / other)", q: 1, up: diff, a: diff });
            }
            for (const x of billLines) {
              await client.query(
                `INSERT INTO ipd_bill_items (id, inward_id, hospital_id, category, description, qty, unit_price, amount, created_by, rx_id)
                 VALUES ($1,$2,$3,'medicine',$4,$5,$6,$7,$8,$9)`,
                ["ibi_" + randomBytes(6).toString("hex"), p.inward_id, p.hospital_id, x.d.slice(0, 200), x.q, x.up, x.a, req.user.id || null, p.id]);
            }
          }
        }
    }

    // Round Off (optional): the saved bill total goes to the nearest whole rupee. Not used when charged to the IP main bill.
    let roundOffAmt = 0;
    if (status === "handed_over" && req.body.roundOff === true && req.body.chargeToIpBill !== true && billAmount != null && Number.isFinite(billAmount)) {
      const roundedBill = Math.round(billAmount);
      roundOffAmt = Math.round((roundedBill - billAmount) * 100) / 100;
      billAmount = roundedBill;
    }
    const now = new Date().toISOString();
    const timestampCol = status === "packed" ? "packed_at" : status === "ready" ? "ready_at" : "handed_over_at";
    const vals = [status, now];
    let setClause = `status=$1, ${timestampCol}=$2`;
    if (status === "packed") {
      vals.push(req.user.pharmacyStaffId || null); setClause += `, packed_by=$${vals.length}`;
      if (dispensedJson) { vals.push(dispensedJson); setClause += `, dispensed_items=$${vals.length}`; }
    }
    if (status === "handed_over" && dispensedJson) { vals.push(dispensedJson); setClause += `, dispensed_items=$${vals.length}`; }
    if (status === "handed_over") {
      vals.push(billAmount); setClause += `, bill_amount=$${vals.length}`; vals.push(roundOffAmt); setClause += `, round_off=$${vals.length}`;
      vals.push(tabletsSold); setClause += `, tablets_sold=$${vals.length}`; if (req.body.chargeToIpBill === true) setClause += ", ip_billed=true";
      if (manualJson) { vals.push(manualJson); setClause += `, manual_items=$${vals.length}`; }
      { const pm = String(req.body.paymentMode || "cash").toLowerCase();
        vals.push(req.body.chargeToIpBill === true ? null : (["cash", "upi", "insurance"].includes(pm) ? pm : "cash")); setClause += `, payment_mode=$${vals.length}`; }
    }
    if (status === "handed_over" && !p.bill_no) {
      await billReady;
      const bn = await client.query(
        "INSERT INTO pharmacy_bill_counters (hospital_id, last_no) VALUES ($1, 1) " +
        "ON CONFLICT (hospital_id) DO UPDATE SET last_no = pharmacy_bill_counters.last_no + 1 RETURNING last_no",
        [p.hospital_id]);
      vals.push(bn.rows[0].last_no); setClause += `, bill_no=$${vals.length}`;
    }
    vals.push(p.id);
    const upd = await client.query(`UPDATE prescriptions SET ${setClause} WHERE id=$${vals.length} RETURNING *`, vals);
    await client.query("COMMIT");

    const row = upd.rows[0];
    const updated = { ...row, items: JSON.parse(row.items || "[]") };
    try {
      broadcast(`patient_${row.patient_id}`, {
        type: "prescription_update", prescriptionId: row.id, status: row.status, patientId: row.patient_id,
      });
    } catch (_) {}
    try { broadcast(`hospital_${row.hospital_id}`, { type: "pharmacy_update", status: row.status }); } catch (_) {}
    res.json(updated);
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch (_) {}
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// ── GET medicines catalog ─────────────────────────────────────────────────────
// ── Walk-in / outside-prescription counter bill (pharmacy "Create Bill") ──────────────────
// Saved as a normal handed-over prescription row with no booking, patient or doctor, so Revenue, Sales History,
// Patient Purchases, the invoice, the bill number and the Cash/UPI/Insurance split all pick it up unchanged.
// Walk-in rows are recognised by patient_id IS NULL and notes starting with "Walk-in sale".
router.post("/walk-in-bill", requirePharmacyOrAdmin, async (req, res) => {
  const client = await pool.connect();
  let began = false;
  const fail = async (code, msg) => {
    if (began) { try { await client.query("ROLLBACK"); } catch (_) {} began = false; }
    return res.status(code).json({ error: msg });
  };
  try {
    const hid = req.user.role === "pharmacy" ? req.user.hospitalId : (req.body || {}).hospitalId;
    if (!hid) return res.status(400).json({ error: "hospitalId required" });
    const b = req.body || {};
    const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

    const customer = String(b.customerName || "").trim().slice(0, 120);
    if (!customer) return res.status(400).json({ error: "Enter the customer name" });
    const phone = String(b.customerPhone || "").replace(/\D/g, "").slice(0, 15);
    const doctor = String(b.doctorName || "").trim().slice(0, 120);
    const source = b.source === "old" ? "Old prescription" : "Outside prescription";
    const note = String(b.note || "").trim().slice(0, 300);
    const payMode = String(b.paymentMode || "").toLowerCase();
    if (!["cash", "upi", "insurance"].includes(payMode)) return res.status(400).json({ error: "Select the payment mode collected at the counter" });
    const discPct = Number(b.discountPct) || 0;
    if (!(discPct >= 0 && discPct <= 100)) return res.status(400).json({ error: "Discount must be between 0 and 100" });

    const raw = Array.isArray(b.items) ? b.items.slice(0, 60) : [];
    if (!raw.length) return res.status(400).json({ error: "Add at least one medicine" });
    const clean = [];
    for (const l of raw) {
      const inventoryItemId = l && l.inventoryItemId ? String(l.inventoryItemId) : "";
      const name = String((l && l.name) || "").trim().slice(0, 200);
      const qtyRaw = Number(l && l.quantity);
      const up = Math.round(Number(l && l.unitPrice) * 10000) / 10000;
      if (!inventoryItemId && !name) return res.status(400).json({ error: "Enter a medicine name for every line" });
      if (!(qtyRaw > 0) || qtyRaw > 100000) return res.status(400).json({ error: "Enter a valid quantity for " + (name || "every medicine") });
      if (!(up >= 0) || up > 10000000) return res.status(400).json({ error: "Enter a valid rate for " + (name || "every medicine") });
      clean.push({ inventoryItemId, name, qty: inventoryItemId ? Math.round(qtyRaw) : qtyRaw, up });
    }

    await roundOffReady;
    await billReady;
    await client.query("BEGIN"); began = true;
    const hosp = await client.query("SELECT name FROM hospitals WHERE id=$1", [hid]);
    if (!hosp.rows.length) return fail(404, "Hospital not found");

    // Same per-hospital bill counter as the prescription bills, inside this transaction (rolls back with it).
    const bn = await client.query(
      "INSERT INTO pharmacy_bill_counters (hospital_id, last_no) VALUES ($1, 1) " +
      "ON CONFLICT (hospital_id) DO UPDATE SET last_no = pharmacy_bill_counters.last_no + 1 RETURNING last_no", [hid]);
    const billNo = bn.rows[0].last_no;

    const { takeFromBatches } = require("../services/batches");
    const items = [], dispensed = [], manual = [];
    let subtotal = 0, tabletsSold = 0;
    for (const l of clean) {
      if (l.inventoryItemId) {
        const inv = await client.query("SELECT * FROM inventory_items WHERE id=$1 AND hospital_id=$2 AND archived_at IS NULL FOR UPDATE", [l.inventoryItemId, hid]);
        if (!inv.rows.length) return fail(404, "A medicine in this bill was not found in stock. Refresh and try again.");
        const row = inv.rows[0];
        const packSize = Number(row.pack_size) || 1;
        const qty = l.qty;
        if (!(qty > 0)) return fail(400, "Invalid quantity for " + row.name);
        if (isWholePack(row) && qty % packSize !== 0) {
          return fail(400, row.name + " is dispensed in whole " + (row.pack_unit || "bottle") + "s only. Enter a whole number of " + (row.pack_unit || "bottle") + "s.");
        }
        if (Math.round(Number(row.quantity) * packSize) < qty) {
          return fail(409, "Not enough stock for " + row.name + ": available " + Math.round(Number(row.quantity) * packSize) + ", needed " + qty);
        }
        const units = Math.round((qty / packSize) * 1000) / 1000;
        const usedBatches = await takeFromBatches(client, row.id, qty);
        await client.query("UPDATE inventory_items SET quantity=GREATEST(quantity-$1,0), updated_at=now() WHERE id=$2", [units, row.id]);
        await client.query(
          "INSERT INTO inventory_transactions (id, hospital_id, item_id, type, quantity, reason, created_by) VALUES ($1,$2,$3,'out',$4,$5,$6)",
          ["invtx_" + randomBytes(5).toString("hex"), hid, row.id, units,
           "Walk-in sale: dispensed " + qty + " to " + customer + " (Bill " + billNo + ")", req.user.pharmacyStaffId || req.user.id || null]);
        const amount = r2(qty * l.up);
        subtotal += amount; tabletsSold += qty;
        dispensed.push({ index: items.length, name: row.name, inventoryItemId: row.id, inventoryName: row.name,
                         tablets: qty, suggested: qty, reduced: false, reason: null, units, batches: usedBatches, unitPrice: l.up, amount });
        items.push({ name: row.name, dosage: "", duration: "", instructions: "", quantity: qty });
      } else {
        const amount = r2(l.qty * l.up);
        subtotal += amount;
        manual.push({ name: l.name, quantity: l.qty, unitPrice: l.up, amount });
        items.push({ name: l.name, dosage: "", duration: "", instructions: "" });
      }
    }
    subtotal = r2(subtotal);
    const discountAmount = r2(subtotal * discPct / 100);
    let total = r2(subtotal - discountAmount);
    let roundOffAmt = 0;
    if (b.roundOff === true) { const roundedTotal = Math.round(total); roundOffAmt = r2(roundedTotal - total); total = roundedTotal; }

    const parts = ["Walk-in sale (" + source + ")"];
    if (phone) parts.push("Phone: " + phone);
    if (doctor) parts.push("Prescribed by: " + doctor);
    if (discPct > 0) parts.push("Discount " + discPct + "%");
    if (note) parts.push(note);
    const id = "rx_" + randomBytes(6).toString("hex");
    const ins = await client.query(
      `INSERT INTO prescriptions
         (id, booking_id, doctor_id, doctor_name, patient_id, patient_name, hospital_id, hospital_name, items, notes,
          status, packed_by, packed_at, ready_at, handed_over_at, dispensed_items, manual_items,
          bill_amount, tablets_sold, ip_billed, payment_mode, bill_no, patient_type, round_off)
       VALUES ($1,NULL,NULL,$2,NULL,$3,$4,$5,$6,$7,'handed_over',$8,now(),now(),now(),$9,$10,$11,$12,false,$13,$14,'OP',$15)
       RETURNING id, bill_no`,
      [id, doctor || source, customer, hid, hosp.rows[0].name || "", JSON.stringify(items), parts.join(" | "),
       req.user.pharmacyStaffId || null, JSON.stringify(dispensed), manual.length ? JSON.stringify(manual) : null,
       total, tabletsSold, payMode, billNo, roundOffAmt]);
    await client.query("COMMIT"); began = false;

    try { broadcast("hospital_" + hid, { type: "pharmacy_update", status: "handed_over" }); } catch (_) {}
    res.json({ id: ins.rows[0].id, billNo: ins.rows[0].bill_no, subtotal, discountAmount, roundOff: roundOffAmt, total });
  } catch (err) {
    if (began) { try { await client.query("ROLLBACK"); } catch (_) {} }
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

router.get("/walk-in-bills", requirePharmacyOrAdmin, async (req, res) => {
  try {
    const hid = req.user.role === "pharmacy" ? req.user.hospitalId : req.query.hospitalId;
    if (!hid) return res.status(400).json({ error: "hospitalId required" });
    const { rows } = await pool.query(
      "SELECT id, bill_no, patient_name, bill_amount, payment_mode, handed_over_at, notes FROM prescriptions " +
      "WHERE hospital_id=$1 AND patient_id IS NULL AND COALESCE(notes,'') LIKE 'Walk-in sale%' " +
      "ORDER BY handed_over_at DESC NULLS LAST LIMIT 30", [hid]);
    res.set("Cache-Control", "no-store");
    res.json(rows.map(r => ({ id: r.id, billNo: r.bill_no, customerName: r.patient_name, total: Number(r.bill_amount) || 0,
                              paymentMode: r.payment_mode || null, at: r.handed_over_at, notes: r.notes || "" })));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get("/medicines", requireAuth, async (req, res) => {
  try {
    const q = String(req.query.q || "").trim().toLowerCase();

    // hospital: from the token, else from the doctor's record (doctor tokens carry no hospitalId)
    let hospitalId = (req.user && req.user.hospitalId) || null;
    if (!hospitalId && req.user && req.user.doctorId) {
      const d = await pool.query("SELECT hospital_id FROM doctors WHERE id=$1", [req.user.doctorId]);
      if (d.rows.length) hospitalId = d.rows[0].hospital_id;
    }
    if (!hospitalId && req.user && req.user.role === "admin") hospitalId = req.query.hospitalId || null;

    // 1) global catalog
    const cParams = [];
    let cWhere = "";
    if (q) { cParams.push(`%${q}%`); cWhere = " WHERE LOWER(name) LIKE $1"; }
    const cat = await pool.query(`SELECT * FROM medicines${cWhere} ORDER BY name ASC LIMIT 50`, cParams);

    // 2) this hospital's pharmacy inventory
    let stock = [];
    if (hospitalId) {
      const sParams = [hospitalId];
      let sWhere = "";
      if (q) { sParams.push(`%${q}%`); sWhere = " AND LOWER(name) LIKE $2"; }
      const inv = await pool.query(
        `SELECT id, name, quantity, med_category FROM inventory_items
          WHERE hospital_id=$1 AND category='medicines' AND archived_at IS NULL${sWhere}
          ORDER BY name ASC LIMIT 50`, sParams);
      stock = inv.rows;
    }

    // 3) merge: inventory first, then catalog entries not already listed
    const out = [];
    const seen = new Set();
    for (const s of stock) {
      const key = String(s.name).toLowerCase().trim();
      if (seen.has(key)) continue;
      seen.add(key);
      const cat0 = String(s.med_category || "").trim();
      const isTablet = !cat0 || cat0 === "Tablet" || cat0 === "Capsule";
      const qty = Number(s.quantity) || 0;
      out.push({ id: s.id, name: s.name, in_inventory: true, is_tablet: isTablet, quantity: qty, in_stock: qty > 0 });
    }
    for (const m of cat.rows) {
      const key = String(m.name).toLowerCase().trim();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ ...m, in_inventory: false, is_tablet: false, in_stock: false });
    }
    res.json(out.slice(0, 100));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET pharmacy staff (admin/hospital-admin only) ────────────────────────────
router.get("/staff", requireAdminOrHospitalAdmin, async (req, res) => {
  try {
    
    const hospitalId = req.user.role === "admin" ? req.query.hospitalId : req.user.hospitalId;
    if (!hospitalId) return res.status(400).json({ error: "hospitalId required" });
    const { rows } = await pool.query(
      "SELECT id, name, phone, code, is_active, created_at FROM pharmacy_staff WHERE hospital_id=$1 AND code NOT LIKE '%~%' ORDER BY created_at DESC",
      [hospitalId]
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST create pharmacy staff ────────────────────────────────────────────────
router.post("/staff", requireAdminOrHospitalAdmin, async (req, res) => {
  try {
    
    const { name, phone, hospitalId, password } = req.body;
    if (phone && !/^[0-9+\-\s]{7,15}$/.test(String(phone).trim())) return res.status(400).json({ error: "Enter a valid contact number" });
    if (!password || String(password).length < 6)
      return res.status(400).json({ error: "Password must be at least 6 characters" });
    const passwordHash = await bcrypt.hash(String(password), 10);
    if (!name || !phone || !hospitalId)
      return res.status(400).json({ error: "name, phone, hospitalId required" });
    if (req.user.role === "hospital_admin" && req.user.hospitalId !== hospitalId)
      return res.status(403).json({ error: "You can only add staff to your own hospital" });

    const code = await issueCode(hospitalId, "pharmacy");
    const id = "ps_" + uuidv4().replace(/-/g, "").substring(0, 16);
    const { rows } = await pool.query(
      "INSERT INTO pharmacy_staff (id, hospital_id, code, name, phone, password) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, name, phone, code, is_active, created_at",
      [id, hospitalId, code, name, phone, passwordHash]
    );
    await syncPassword({ type: "pharmacy", id: id, hospitalId: hospitalId, plain: String(password), action: "create", actorId: req.user && req.user.id });
    res.status(201).json(rows[0]);
  } catch (err) {
    if (err.message.includes("unique")) return res.status(409).json({ error: "Phone already registered" });
    res.status(500).json({ error: err.message });
  }
});

// ── DELETE pharmacy staff ─────────────────────────────────────────────────────
router.delete("/staff/:id", requireAdminOrHospitalAdmin, async (req, res) => {
  try {
    if (req.user.role === "hospital_admin") {
      const { rows } = await pool.query(
        "UPDATE pharmacy_staff SET is_active=0, code=CASE WHEN code LIKE '%~%' THEN code ELSE code || '~' || (SELECT count(*)+1 FROM pharmacy_staff x WHERE x.code LIKE pharmacy_staff.code || '~%') END WHERE id=$1 AND hospital_id=$2 RETURNING id",
        [req.params.id, req.user.hospitalId]
      );
      if (!rows.length) return res.status(404).json({ error: "Staff not found" });
      await pool.query("UPDATE hospital_staff SET is_active=0, removed_at=now() WHERE login_type='pharmacy' AND login_id=$1", [req.params.id]);
      return res.json({ success: true });
    }
    await pool.query("UPDATE pharmacy_staff SET is_active=0, code=CASE WHEN code LIKE '%~%' THEN code ELSE code || '~' || (SELECT count(*)+1 FROM pharmacy_staff x WHERE x.code LIKE pharmacy_staff.code || '~%') END WHERE id=$1", [req.params.id]);
    await pool.query("UPDATE hospital_staff SET is_active=0, removed_at=now() WHERE login_type='pharmacy' AND login_id=$1", [req.params.id]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PATCH reset pharmacy staff password (admin / hospital-admin)
router.patch("/staff/:id/password", requireAdminOrHospitalAdmin, async (req, res) => {
  try {
    const { password } = req.body;
    if (!password || String(password).length < 6)
      return res.status(400).json({ error: "Password must be at least 6 characters" });
    const hash = await bcrypt.hash(String(password), 10);
    let result;
    if (req.user.role === "hospital_admin") {
      result = await pool.query(
        "UPDATE pharmacy_staff SET password=$1, first_login=0 WHERE id=$2 AND hospital_id=$3 RETURNING id",
        [hash, req.params.id, req.user.hospitalId]
      );
    } else {
      result = await pool.query(
        "UPDATE pharmacy_staff SET password=$1, first_login=0 WHERE id=$2 RETURNING id",
        [hash, req.params.id]
      );
    }
    if (!result.rows.length) return res.status(404).json({ error: "Staff not found" });
    await syncPassword({ type: "pharmacy", id: req.params.id, plain: String(password), action: "change", actorId: req.user && req.user.id });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
