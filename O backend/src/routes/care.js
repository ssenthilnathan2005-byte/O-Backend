"use strict";
// Care reminders: separate module. Own tables, own routes, patient-only.
const express = require("express");
const { pool } = require("../db/init");
const { requireAuth } = require("../middleware/auth");

const router = express.Router();

const CONDITIONS = ["BP", "Sugar", "Cholesterol", "Thyroid", "Heart", "Other"];
const FREQS = ["daily", "weekly", "monthly", "none"];

let ready = null;
function ensureTables() {
  if (!ready) {
    ready = (async () => {
      await pool.query(
        "CREATE TABLE IF NOT EXISTS care_consent (" +
          "patient_id TEXT PRIMARY KEY, consented_at TIMESTAMPTZ NOT NULL DEFAULT NOW())"
      );
      await pool.query(
        "CREATE TABLE IF NOT EXISTS care_items (" +
          "id SERIAL PRIMARY KEY, patient_id TEXT NOT NULL, condition TEXT NOT NULL, " +
          "medicine TEXT, frequency TEXT NOT NULL DEFAULT 'none', last_check DATE, check_gap_days INTEGER, " +
          "created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), " +
          "UNIQUE (patient_id, condition))"
      );
      await pool.query(
        "CREATE TABLE IF NOT EXISTS care_checkins (" +
          "id SERIAL PRIMARY KEY, item_id INTEGER NOT NULL, patient_id TEXT NOT NULL, " +
          "period_start DATE NOT NULL, taken BOOLEAN NOT NULL, " +
          "created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE (item_id, period_start))"
      );
    })().catch((e) => {
      ready = null;
      throw e;
    });
  }
  return ready;
}

// Start date of the current (offset 0) or an earlier period, in IST.
function periodStart(freq, offset) {
  const d = new Date(Date.now() + 19800000);
  d.setUTCHours(0, 0, 0, 0);
  if (freq === "daily") d.setUTCDate(d.getUTCDate() - offset);
  else if (freq === "weekly") {
    const dow = (d.getUTCDay() + 6) % 7;
    d.setUTCDate(d.getUTCDate() - dow - 7 * offset);
  } else {
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() - offset);
  }
  return d.toISOString().slice(0, 10);
}

function todayIst() {
  const d = new Date(Date.now() + 19800000);
  d.setUTCHours(0, 0, 0, 0);
  return d;
}

function patientOnly(req, res, next) {
  const u = req.user || {};
  const id = u.id || u.userId;
  if (!id || (u.role && u.role !== "patient")) {
    return res.status(403).json({ error: "Patients only" });
  }
  req.pid = String(id);
  next();
}

router.use(requireAuth, patientOnly, async (req, res, next) => {
  try {
    await ensureTables();
    next();
  } catch (e) {
    console.error("[care ensureTables]", e.message);
    res.status(500).json({ error: "Care reminders unavailable" });
  }
});

// GET /api/care/mine
router.get("/mine", async (req, res) => {
  try {
    const c = await pool.query("SELECT consented_at FROM care_consent WHERE patient_id=$1", [req.pid]);
    if (!c.rows[0]) return res.json({ consented: false, items: [] });

    const it = await pool.query(
      "SELECT id, condition, medicine, frequency, to_char(last_check,'YYYY-MM-DD') AS last_check, check_gap_days " +
        "FROM care_items WHERE patient_id=$1 ORDER BY id",
      [req.pid]
    );
    const ck = await pool.query(
      "SELECT item_id, to_char(period_start,'YYYY-MM-DD') AS ps, taken FROM care_checkins " +
        "WHERE patient_id=$1 AND period_start >= (CURRENT_DATE - INTERVAL '150 days')",
      [req.pid]
    );
    const map = {};
    ck.rows.forEach((r) => { map[r.item_id + "|" + r.ps] = r.taken; });

    const today = todayIst();
    const items = it.rows.map((r) => {
      const out = {
        id: r.id,
        condition: r.condition,
        medicine: r.medicine || "",
        frequency: r.frequency,
        lastCheck: r.last_check,
        checkGapDays: r.check_gap_days,
        takenThisPeriod: null,
        last4: null,
        checkStatus: null,
        daysToCheck: null,
      };
      if (r.frequency !== "none") {
        const cur = map[r.id + "|" + periodStart(r.frequency, 0)];
        out.takenThisPeriod = cur === undefined ? null : cur;
        let taken = 0;
        for (let i = 0; i < 4; i++) {
          if (map[r.id + "|" + periodStart(r.frequency, i)] === true) taken++;
        }
        out.last4 = { taken, total: 4 };
      }
      if (r.last_check && r.check_gap_days) {
        const due = new Date(r.last_check + "T00:00:00Z");
        due.setUTCDate(due.getUTCDate() + r.check_gap_days);
        const left = Math.round((due.getTime() - today.getTime()) / 86400000);
        out.daysToCheck = left;
        out.checkStatus = left < 0 ? "overdue" : left <= 3 ? "due_soon" : "ok";
      }
      return out;
    });
    res.json({ consented: true, consentedAt: c.rows[0].consented_at, items });
  } catch (e) {
    console.error("[care GET /mine]", e.message);
    res.status(500).json({ error: "Could not load care reminders" });
  }
});

// POST /api/care/consent
router.post("/consent", async (req, res) => {
  try {
    await pool.query(
      "INSERT INTO care_consent (patient_id) VALUES ($1) ON CONFLICT (patient_id) DO NOTHING",
      [req.pid]
    );
    res.json({ ok: true });
  } catch (e) {
    console.error("[care POST /consent]", e.message);
    res.status(500).json({ error: "Could not save consent" });
  }
});

// DELETE /api/care/consent : withdraw and delete everything
router.delete("/consent", async (req, res) => {
  try {
    await pool.query("DELETE FROM care_checkins WHERE patient_id=$1", [req.pid]);
    await pool.query("DELETE FROM care_items WHERE patient_id=$1", [req.pid]);
    await pool.query("DELETE FROM care_consent WHERE patient_id=$1", [req.pid]);
    res.json({ ok: true });
  } catch (e) {
    console.error("[care DELETE /consent]", e.message);
    res.status(500).json({ error: "Could not delete" });
  }
});

async function hasConsent(pid) {
  const r = await pool.query("SELECT 1 FROM care_consent WHERE patient_id=$1", [pid]);
  return !!r.rows[0];
}

// PUT /api/care/items : add or update one condition
router.put("/items", async (req, res) => {
  try {
    if (!(await hasConsent(req.pid))) return res.status(403).json({ error: "Consent needed" });
    const b = req.body || {};
    const condition = String(b.condition || "");
    if (!CONDITIONS.includes(condition)) return res.status(400).json({ error: "Invalid condition" });
    const frequency = b.frequency || "none";
    if (!FREQS.includes(frequency)) return res.status(400).json({ error: "Invalid frequency" });
    const medicine = b.medicine ? String(b.medicine).trim().slice(0, 100) : null;
    let lastCheck = null;
    if (b.lastCheck) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.lastCheck))) return res.status(400).json({ error: "Invalid date" });
      lastCheck = String(b.lastCheck);
    }
    let gap = null;
    if (b.checkGapDays !== undefined && b.checkGapDays !== null && b.checkGapDays !== "") {
      gap = parseInt(b.checkGapDays, 10);
      if (!(gap >= 1 && gap <= 730)) return res.status(400).json({ error: "Invalid gap" });
    }
    const { rows } = await pool.query(
      "INSERT INTO care_items (patient_id, condition, medicine, frequency, last_check, check_gap_days) " +
        "VALUES ($1,$2,$3,$4,$5,$6) " +
        "ON CONFLICT (patient_id, condition) DO UPDATE SET medicine=EXCLUDED.medicine, " +
        "frequency=EXCLUDED.frequency, last_check=EXCLUDED.last_check, " +
        "check_gap_days=EXCLUDED.check_gap_days, updated_at=NOW() RETURNING id",
      [req.pid, condition, medicine, frequency, lastCheck, gap]
    );
    res.json({ ok: true, id: rows[0].id });
  } catch (e) {
    console.error("[care PUT /items]", e.message);
    res.status(500).json({ error: "Could not save" });
  }
});

// DELETE /api/care/items/:id
router.delete("/items/:id", async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ error: "Invalid id" });
    await pool.query("DELETE FROM care_checkins WHERE item_id=$1 AND patient_id=$2", [id, req.pid]);
    await pool.query("DELETE FROM care_items WHERE id=$1 AND patient_id=$2", [id, req.pid]);
    res.json({ ok: true });
  } catch (e) {
    console.error("[care DELETE /items]", e.message);
    res.status(500).json({ error: "Could not delete" });
  }
});

// POST /api/care/items/:id/checkin  body: { taken: true|false }
router.post("/items/:id/checkin", async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ error: "Invalid id" });
    const taken = !!(req.body && req.body.taken);
    const it = await pool.query(
      "SELECT frequency FROM care_items WHERE id=$1 AND patient_id=$2",
      [id, req.pid]
    );
    if (!it.rows[0]) return res.status(404).json({ error: "Not found" });
    if (it.rows[0].frequency === "none") return res.status(400).json({ error: "No schedule set" });
    await pool.query(
      "INSERT INTO care_checkins (item_id, patient_id, period_start, taken) VALUES ($1,$2,$3,$4) " +
        "ON CONFLICT (item_id, period_start) DO UPDATE SET taken=EXCLUDED.taken",
      [id, req.pid, periodStart(it.rows[0].frequency, 0), taken]
    );
    res.json({ ok: true });
  } catch (e) {
    console.error("[care POST /checkin]", e.message);
    res.status(500).json({ error: "Could not save" });
  }
});

module.exports = router;
