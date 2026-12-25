"use strict";
// Tamil Nadu hospital directory. Read-only for the public.
// Kept in its own table: the hospitals table and the booking flow are not changed.
const express = require("express");
const { pool } = require("../db/init");
const { requireAdmin } = require("../middleware/auth");
const { normalizeDistrict, makeId } = require("../services/directoryImport");
const { ensureDirectoryTable } = require("../db/directory");

const router = express.Router();
const PAGE_SIZE = 30;

router.use(async (_req, res, next) => {
  try { await ensureDirectoryTable(); next(); }
  catch (e) {
    console.error("[directory] table:", e.message);
    res.status(500).json({ error: "Directory is unavailable. Please try again." });
  }
});

// A hospital is bookable only when it is linked AND has at least one visible doctor.
const BOOKABLE = `(h.id IS NOT NULL AND EXISTS (SELECT 1 FROM doctors d
  WHERE d.hospital_id = h.id AND COALESCE(to_jsonb(d)->>'is_active','1') <> '0' AND d.code NOT LIKE '%~%'))`;
const FROM = "FROM directory_hospitals x LEFT JOIN hospitals h ON h.id = x.linked_hospital_id";

const fail = (res, where, err) => {
  console.error(`[directory] ${where}:`, err.message);
  res.status(500).json({ error: "Could not load the directory. Please try again." });
};
const str = (v, max = 100) => (typeof v === "string" ? v.trim().slice(0, max) : "");

router.get("/districts", async (_req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT COALESCE(x.district,'Other') AS district, COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE ${BOOKABLE})::int AS bookable
         ${FROM} GROUP BY 1 ORDER BY 1`);
    res.json({ districts: rows });
  } catch (err) { fail(res, "districts", err); }
});

router.get("/", async (req, res) => {
  try {
    const where = [], params = [];
    const add = (v) => "$" + params.push(v);
    const district = str(req.query.district);
    if (district === "Other") where.push("x.district IS NULL");
    else if (district) where.push("x.district = " + add(normalizeDistrict(district) || district));
    const q = str(req.query.q).replace(/[\\%_]/g, "\\$&");
    if (q) {
      const p = add("%" + q + "%");
      where.push(`(x.name ILIKE ${p} OR x.address ILIKE ${p} OR x.pincode ILIKE ${p} OR h.name ILIKE ${p})`);
    }
    if (req.query.bookable === "1") where.push(BOOKABLE);

    const lat = parseFloat(req.query.lat), lng = parseFloat(req.query.lng);
    const near = Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
    const whereSql = where.length ? "WHERE " + where.join(" AND ") : "";
    const count = await pool.query(`SELECT COUNT(*)::int AS n ${FROM} ${whereSql}`, params);

    let distance = "NULL::float8";
    if (near) {
      const la = add(lat) + "::float8", ln = add(lng) + "::float8";
      distance = `CASE WHEN x.lat IS NULL OR x.lng IS NULL THEN NULL ELSE 6371 * 2 * asin(least(1, sqrt(power(sin(radians(x.lat - ${la}) / 2), 2) +
        cos(radians(${la})) * cos(radians(x.lat)) * power(sin(radians(x.lng - ${ln}) / 2), 2)))) END`;
    }
    const page = Math.min(Math.max(parseInt(req.query.page, 10) || 1, 1), 100000);
    const { rows } = await pool.query(
      `SELECT x.id, COALESCE(h.name, x.name) AS name, x.district, x.pincode,
              COALESCE(NULLIF(h.address,''), x.address) AS address,
              COALESCE(NULLIF(h.phone,''), x.phone) AS phone,
              x.ownership, x.category, x.lat, x.lng, x.loc_approx AS "approx", h.id AS "hospitalId",
              ${BOOKABLE} AS bookable, ${distance} AS "distanceKm"
         ${FROM} ${whereSql}
        ORDER BY ${near ? '"distanceKm" ASC NULLS LAST,' : "bookable DESC,"} name ASC, x.id
        LIMIT ${PAGE_SIZE} OFFSET ${add((page - 1) * PAGE_SIZE)}`, params);
    res.json({ total: count.rows[0].n, page, pageSize: PAGE_SIZE, items: rows });
  } catch (err) { fail(res, "list", err); }
});

// ── Platform admin only: mark which hospitals are with Doctor Booked ─────────
// Link (or unlink with hospitalId: null) an existing directory entry.
router.put("/:id/link", requireAdmin, async (req, res) => {
  try {
    const hospitalId = str(req.body?.hospitalId) || null;
    if (hospitalId) {
      const h = await pool.query("SELECT 1 FROM hospitals WHERE id = $1", [hospitalId]);
      if (!h.rowCount) return res.status(404).json({ error: "Hospital not found" });
      const used = await pool.query(
        "SELECT name FROM directory_hospitals WHERE linked_hospital_id = $1 AND id <> $2", [hospitalId, req.params.id]);
      if (used.rowCount) return res.status(409).json({ error: "Already linked to " + used.rows[0].name });
    }
    const r = await pool.query(
      "UPDATE directory_hospitals SET linked_hospital_id = $1, updated_at = now() WHERE id = $2",
      [hospitalId, req.params.id]);
    if (!r.rowCount) return res.status(404).json({ error: "Directory entry not found" });
    res.json({ ok: true });
  } catch (err) { fail(res, "link", err); }
});

// Add an onboarded hospital that is missing from the government list.
router.post("/from-hospital", requireAdmin, async (req, res) => {
  try {
    const hospitalId = str(req.body?.hospitalId);
    const district = normalizeDistrict(req.body?.district);
    if (!district) return res.status(400).json({ error: "Choose a Tamil Nadu district" });
    const h = await pool.query("SELECT id, name, address, phone FROM hospitals WHERE id = $1", [hospitalId]);
    if (!h.rowCount) return res.status(404).json({ error: "Hospital not found" });
    const used = await pool.query("SELECT 1 FROM directory_hospitals WHERE linked_hospital_id = $1", [hospitalId]);
    if (used.rowCount) return res.status(409).json({ error: "This hospital is already in the directory" });
    const x = h.rows[0];
    const id = makeId(x.name, "", district);
    const r = await pool.query(
      `INSERT INTO directory_hospitals (id, name, district, address, phone, source, linked_hospital_id)
       VALUES ($1,$2,$3,$4,$5,'doctorbooked',$6)
       ON CONFLICT (id) DO UPDATE SET linked_hospital_id = EXCLUDED.linked_hospital_id, updated_at = now()
         WHERE directory_hospitals.linked_hospital_id IS NULL`,
      [id, x.name, district, x.address || "", x.phone || "", hospitalId]);
    if (!r.rowCount) return res.status(409).json({ error: "An entry with this name is linked to another hospital" });
    res.status(201).json({ ok: true, id });
  } catch (err) { fail(res, "from-hospital", err); }
});

module.exports = router;
