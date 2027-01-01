"use strict";
// India hospital / blood bank directory (government open data) linked to Doctor Booked hospitals.
//   GET    /api/directory/meta                 counts per state (public)
//   GET    /api/directory/districts            districts of a state (public)
//   GET    /api/directory/search               search + filters + live beds (public)
//   POST   /api/directory/:id/add-to-platform  create a Doctor Booked hospital from a listing (admin)
//   POST   /api/directory/:id/link             link a listing to an existing Doctor Booked hospital (admin)
//   DELETE /api/directory/:id/link             unlink (the hospital itself is kept) (admin)
const express = require("express");
const { pool } = require("../db/init");
const { requireAdmin } = require("../middleware/auth");

const router = express.Router();

const MIGRATION = `
  CREATE TABLE IF NOT EXISTS directory_facilities (
    id BIGSERIAL PRIMARY KEY,
    source TEXT NOT NULL DEFAULT 'datagov',
    source_ref TEXT NOT NULL,
    facility_type TEXT NOT NULL CHECK (facility_type IN ('hospital','blood_bank')),
    name TEXT NOT NULL,
    category TEXT, care_type TEXT, systems_of_medicine TEXT,
    address TEXT, state TEXT, district TEXT, pincode TEXT,
    phone TEXT, emergency_phone TEXT, ambulance_phone TEXT,
    email TEXT, website TEXT,
    lat DOUBLE PRECISION, lng DOUBLE PRECISION,
    specialties TEXT, facilities TEXT,
    total_beds INTEGER,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (source, source_ref)
  );
  ALTER TABLE directory_facilities ADD COLUMN IF NOT EXISTS platform_hospital_id TEXT; ALTER TABLE directory_facilities ADD COLUMN IF NOT EXISTS working_hours TEXT, ADD COLUMN IF NOT EXISTS rating NUMERIC, ADD COLUMN IF NOT EXISTS rating_count INTEGER, ADD COLUMN IF NOT EXISTS speciality TEXT, ADD COLUMN IF NOT EXISTS tier TEXT, ADD COLUMN IF NOT EXISTS google_place_id TEXT;
  CREATE UNIQUE INDEX IF NOT EXISTS uq_dirfac_platform ON directory_facilities (platform_hospital_id) WHERE platform_hospital_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_dirfac_type_state_district ON directory_facilities (facility_type, state, district);
  CREATE INDEX IF NOT EXISTS idx_dirfac_pincode ON directory_facilities (pincode);
`;
const FK_SQL = `
  DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_dirfac_platform_hospital') THEN
      ALTER TABLE directory_facilities
        ADD CONSTRAINT fk_dirfac_platform_hospital
        FOREIGN KEY (platform_hospital_id) REFERENCES hospitals(id) ON DELETE SET NULL;
    END IF;
  END $$;
`;

// Handlers wait for this, so the first request after a deploy never sees a missing column.
const ready = pool.query(MIGRATION)
  .then(() => pool.query(FK_SQL).catch((e) => console.warn("[directory] fk:", e.message)))
  .then(() => pool.query("CREATE EXTENSION IF NOT EXISTS pg_trgm").catch(() => {}))
  .then(() => pool.query("CREATE INDEX IF NOT EXISTS idx_dirfac_name_trgm ON directory_facilities USING gin (name gin_trgm_ops)").catch(() => {}))
  .catch((e) => console.warn("[directory] migration:", e.message));

const TYPES = new Set(["hospital", "blood_bank"]);
const esc = (s) => s.replace(/[\\%_]/g, (c) => "\\" + c);
const clean = (v) => { const s = String(v == null ? "" : v).trim().slice(0, 80); return s || null; };

// Beds of a Doctor Booked hospital, counted live from the Beds & Wards module.
// A bed in cleaning whose timer has run out counts as free (same rule the ward screen uses).
const BEDS_LATERAL = `
  LEFT JOIN LATERAL (
    SELECT COUNT(*) FILTER (
             WHERE (b.status = 'available' AND b.reserved_booking_id IS NULL)
                OR (b.status = 'maintenance' AND b.cleaning_ends_at IS NOT NULL AND b.cleaning_ends_at <= now())
           ) AS avail,
           COUNT(*) AS total,
           MAX(b.updated_at) AS updated_at
      FROM beds b WHERE b.hospital_id = d.platform_hospital_id
  ) bd ON d.platform_hospital_id IS NOT NULL
`;

function phonesOf(raw) {
  if (!raw) return [];
  return [...new Set(String(raw).split(/[\/,;]/).map((s) => s.trim()).filter((s) => s.replace(/\D/g, "").length >= 6))];
}

// India time helpers for the "open now" filter.
function istMinutes() {
  const p = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(new Date());
  const g = (t) => Number((p.find((x) => x.type === t) || {}).value || 0);
  return (g("hour") % 24) * 60 + g("minute");
}
// true = open now, false = closed now, null = hours not known
function isOpenNow(text, now) {
  if (!text) return null;
  const s = String(text).toLowerCase();
  if (/24\s*(h|hr|hrs|hour|hours)\b|open 24|always open/.test(s)) return true;
  const re = /(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:-|\u2013|\u2014|to)\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/g;
  const to24 = (h, ap) => (ap === "pm" ? (h % 12) + 12 : ap === "am" ? h % 12 : h);
  let m, found = false;
  while ((m = re.exec(s))) {
    found = true;
    const ap2 = m[6];
    let ap1 = m[3] || ap2;
    const b = to24(+m[4], ap2) * 60 + +(m[5] || 0);
    let a = to24(+m[1], ap1) * 60 + +(m[2] || 0);
    if (!m[3] && ap2 === "pm" && a > b) a = to24(+m[1], "am") * 60 + +(m[2] || 0);
    const inside = a <= b ? now >= a && now < b : now >= a || now < b;
    if (inside) return true;
  }
  return found ? false : null;
}

function toItem(r) {
  const onPlatform = !!r.platform_hospital_id;
  const total = r.bed_total != null ? Number(r.bed_total) : 0;
  return {
    id: String(r.id),
    type: r.facility_type,
    name: r.name,
    category: r.category,
    careType: r.care_type,
    systems: r.systems_of_medicine,
    address: r.address,
    state: r.state,
    district: r.district,
    pincode: r.pincode,
    phones: phonesOf(r.phone),
    emergencyPhone: r.emergency_phone,
    ambulancePhone: r.ambulance_phone,
    email: r.email,
    website: r.website,
    lat: r.lat,
    lng: r.lng,
    specialties: r.speciality || r.specialties,
    facilities: r.facilities,
    workingHours: r.working_hours || null,
    rating: r.rating != null ? Number(r.rating) : null,
    ratingCount: r.rating_count != null ? Number(r.rating_count) : null,
    tier: r.tier || null,
    totalBeds: r.total_beds,            // static number from government data (rarely filled)
    onPlatform,
    hospitalId: r.platform_hospital_id || null,
    liveBeds: onPlatform && total > 0
      ? { available: Number(r.avail), total, updatedAt: r.beds_updated_at }
      : null,
  };
}

let metaCache = null, metaAt = 0;
const distCache = new Map();
function bust() {
  metaCache = null; distCache.clear();
  try { require("./hospitals").invalidateHospitalCache(); } catch (_) {}
  try { require("../utils/staticCache").clear(); } catch (_) {}
}

// ── GET /meta ────────────────────────────────────────────────────────────────
router.get("/meta", async (_req, res) => {
  try {
    await ready;
    if (metaCache && Date.now() - metaAt < 10 * 60 * 1000) return res.json(metaCache);
    const { rows } = await pool.query(
      `SELECT facility_type, state, COUNT(*)::int AS n, COUNT(platform_hospital_id)::int AS on_platform
         FROM directory_facilities WHERE state IS NOT NULL
        GROUP BY facility_type, state ORDER BY state`);
    const totals = { hospital: 0, blood_bank: 0, onPlatform: 0 };
    const byState = new Map();
    for (const r of rows) {
      totals[r.facility_type] += r.n;
      totals.onPlatform += r.on_platform;
      if (!byState.has(r.state)) byState.set(r.state, { state: r.state, hospital: 0, blood_bank: 0 });
      byState.get(r.state)[r.facility_type] = r.n;
    }
    metaCache = { totals, states: [...byState.values()] };
    metaAt = Date.now();
    res.json(metaCache);
  } catch (e) {
    console.error("[directory meta]", e.message);
    res.status(500).json({ error: "Could not load directory" });
  }
});

// ── GET /districts?state=&type= ──────────────────────────────────────────────
router.get("/districts", async (req, res) => {
  try {
    await ready;
    const state = clean(req.query.state);
    const type = TYPES.has(req.query.type) ? req.query.type : "hospital";
    if (!state) return res.json([]);
    const key = type + "|" + state.toLowerCase();
    const hit = distCache.get(key);
    if (hit && Date.now() - hit.t < 10 * 60 * 1000) return res.json(hit.rows);
    const { rows } = await pool.query(
      `SELECT district, COUNT(*)::int AS n FROM directory_facilities
        WHERE facility_type=$1 AND lower(state)=lower($2) AND district IS NOT NULL
        GROUP BY district ORDER BY district`, [type, state]);
    const out = rows.map((r) => ({ district: r.district, count: r.n }));
    distCache.set(key, { t: Date.now(), rows: out });
    res.json(out);
  } catch (e) {
    console.error("[directory districts]", e.message);
    res.status(500).json({ error: "Could not load districts" });
  }
});

// ── GET /search ──────────────────────────────────────────────────────────────
router.get("/search", async (req, res) => {
  try {
    await ready;
    const q = String(req.query.q || "").trim().slice(0, 80);
    const type = TYPES.has(req.query.type) ? req.query.type : "hospital";
    const state = clean(req.query.state);
    const district = clean(req.query.district);
    const pincode = String(req.query.pincode || "").replace(/\D/g, "").slice(0, 6);
    const onPlatform = req.query.onPlatform === "1";
    const hasBeds = req.query.hasBeds === "1";
    const speciality = String(req.query.speciality || "").replace(/[^a-z| ]/gi, "").slice(0, 60);
    const openNow = req.query.openNow === "1";
    const uLat = Number(req.query.lat), uLng = Number(req.query.lng);
    const hasUser = req.query.lat !== undefined && req.query.lng !== undefined && Number.isFinite(uLat) && Number.isFinite(uLng);
    const radius = Math.min(Math.max(Number(req.query.radius) || 0, 0), 50);
    const bigMode = openNow || hasUser;
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const page = Math.min(500, Math.max(1, parseInt(req.query.page, 10) || 1));

    const params = [type];
    const where = ["d.facility_type = $1"];
    const add = (sql, val) => { params.push(val); where.push(sql.replace("?", "$" + params.length)); };

    if (state) add("lower(d.state) = lower(?)", state);
    if (district) add("lower(d.district) = lower(?)", district);
    if (pincode.length === 6) add("d.pincode = ?", pincode);
    else if (pincode.length >= 3) add("d.pincode LIKE ?", pincode + "%");
    if (q) {
      if (/^\d{6}$/.test(q)) add("d.pincode = ?", q);
      else {
        params.push("%" + esc(q) + "%");
        const n = "$" + params.length;
        where.push(`(d.name ILIKE ${n} OR d.address ILIKE ${n} OR d.district ILIKE ${n})`);
      }
    }
    if (speciality) {
      params.push("\\m(" + speciality + ")");
      const sp = "$" + params.length;
      where.push(`(d.speciality ~* ${sp} OR d.specialties ~* ${sp})`);
    }
    if (hasUser && radius) {
      const dLat = radius / 111;
      const dLng = radius / (111 * Math.max(Math.cos((uLat * Math.PI) / 180), 0.01));
      add("d.lat >= ?", uLat - dLat);
      add("d.lat <= ?", uLat + dLat);
      add("d.lng >= ?", uLng - dLng);
      add("d.lng <= ?", uLng + dLng);
    }
    if (onPlatform) where.push("d.platform_hospital_id IS NOT NULL");
    if (hasBeds) where.push("COALESCE(bd.avail, 0) > 0");

    params.push(bigMode ? 2000 : limit, bigMode ? 0 : (page - 1) * limit);
    const sql = `
      SELECT d.id, d.facility_type, d.name, d.category, d.care_type, d.systems_of_medicine, d.address,
             d.state, d.district, d.pincode, d.phone, d.emergency_phone, d.ambulance_phone,
             d.email, d.website, d.lat, d.lng,
             left(d.specialties, 400) AS specialties, left(d.facilities, 400) AS facilities,
             d.total_beds, d.platform_hospital_id, d.working_hours, d.rating, d.rating_count, d.speciality, d.tier,
             bd.avail, bd.total AS bed_total, bd.updated_at AS beds_updated_at,
             COUNT(*) OVER() AS full_count
        FROM directory_facilities d ${BEDS_LATERAL}
       WHERE ${where.join(" AND ")}
       ORDER BY (d.platform_hospital_id IS NOT NULL) DESC, d.name ASC, d.id ASC
       LIMIT $${params.length - 1} OFFSET $${params.length}`;
    const { rows } = await pool.query(sql, params);
    let list = rows;
    let total = rows.length ? Number(rows[0].full_count) : 0;
    if (bigMode) {
      if (openNow) {
        const nowMin = istMinutes();
        list = list.filter((r) => isOpenNow(r.working_hours, nowMin) !== false);
      }
      if (hasUser) {
        const rad = (x) => (x * Math.PI) / 180;
        for (const r of list) {
          if (r.lat == null || r.lng == null) { r._dist = null; continue; }
          const a = Math.sin(rad(r.lat - uLat) / 2) ** 2 + Math.cos(rad(uLat)) * Math.cos(rad(r.lat)) * Math.sin(rad(r.lng - uLng) / 2) ** 2;
          r._dist = 12742 * Math.asin(Math.sqrt(a));
        }
        if (radius) list = list.filter((r) => r._dist != null && r._dist <= radius);
        list.sort((a, b) => ((a._dist == null) - (b._dist == null)) || ((a._dist || 0) - (b._dist || 0)) || String(a.name).localeCompare(String(b.name)));
      }
      total = list.length;
      list = list.slice((page - 1) * limit, page * limit);
    }
    res.set("Cache-Control", "no-store");
    res.json({ total, page, limit, items: list.map((r) => ({ ...toItem(r), distanceKm: r._dist != null ? Math.round(r._dist * 10) / 10 : undefined })) });
  } catch (e) {
    console.error("[directory search]", e.message);
    res.status(500).json({ error: "Search failed" });
  }
});

// ── Admin: add a listing to Doctor Booked ────────────────────────────────────
// GET /near?lat=&lng=&radius=&limit=  nearest hospitals with a map point (public)
router.get("/near", async (req, res) => {
  const lat = Number(req.query.lat);
  const lng = Number(req.query.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return res.status(400).json({ error: "lat and lng are required" });
  }
  const radius = Math.min(Math.max(Number(req.query.radius) || 25, 1), 200);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);
  const dLat = radius / 111;
  const dLng = radius / (111 * Math.max(Math.cos((lat * Math.PI) / 180), 0.01));
  const DIST = `(6371 * acos(least(1, greatest(-1,
      cos(radians($1::float8)) * cos(radians(d.lat)) * cos(radians(d.lng) - radians($2::float8))
      + sin(radians($1::float8)) * sin(radians(d.lat))))))`;
  try {
    await ready;
    const { rows } = await pool.query(
      `SELECT d.*, bd.avail, bd.total AS bed_total, bd.updated_at AS beds_updated_at,
              ${DIST} AS dist_km
         FROM directory_facilities d ${BEDS_LATERAL}
        WHERE d.facility_type = 'hospital'
          AND d.lat IS NOT NULL AND d.lng IS NOT NULL
          AND d.lat BETWEEN $3::float8 AND $4::float8
          AND d.lng BETWEEN $5::float8 AND $6::float8
          AND ${DIST} <= $7::float8
        ORDER BY dist_km ASC, d.id ASC
        LIMIT $8`,
      [lat, lng, lat - dLat, lat + dLat, lng - dLng, lng + dLng, radius, limit]);
    res.set("Cache-Control", "no-store");
    res.json({
      radiusKm: radius,
      items: rows.map((r) => ({ ...toItem(r), distanceKm: Math.round(Number(r.dist_km) * 10) / 10 })),
    });
  } catch (e) {
    console.error("[directory near]", e.message);
    res.status(500).json({ error: "Could not load nearby hospitals" });
  }
});

// GET /:id  one listing with full details and live beds (public)
router.get("/:id", async (req, res, next) => {
  if (!/^\d+$/.test(req.params.id)) return next();
  try {
    await ready;
    const { rows } = await pool.query(
      `SELECT d.*, bd.avail, bd.total AS bed_total, bd.updated_at AS beds_updated_at
         FROM directory_facilities d ${BEDS_LATERAL}
        WHERE d.id = $1`, [Number(req.params.id)]);
    if (!rows[0]) return res.status(404).json({ error: "Listing not found" });
    res.set("Cache-Control", "no-store");
    res.json(toItem(rows[0]));
  } catch (e) {
    console.error("[directory detail]", e.message);
    res.status(500).json({ error: "Could not load listing" });
  }
});

router.post("/:id/add-to-platform", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: "Invalid id" });
  const plan = (req.body && req.body.plan) === "premium" ? "premium" : "basic";
  const client = await pool.connect();
  try {
    await ready;
    await client.query("BEGIN");
    const { rows } = await client.query("SELECT * FROM directory_facilities WHERE id=$1 FOR UPDATE", [id]);
    const d = rows[0];
    if (!d) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Listing not found" }); }
    if (d.facility_type !== "hospital") { await client.query("ROLLBACK"); return res.status(400).json({ error: "Only hospitals can be added for booking" }); }
    if (d.platform_hospital_id) { await client.query("ROLLBACK"); return res.status(409).json({ error: "Already on Doctor Booked", hospitalId: d.platform_hospital_id }); }

    const hid = `h_${Date.now()}`;
    const area = d.district || d.state || "India";
    const address = [d.address, d.district, d.state, d.pincode].filter(Boolean).join(", ");
    const phone = phonesOf(d.phone)[0] || "";
    const rate = plan === "basic" ? 8 : 15;
    await client.query(
      "INSERT INTO hospitals (id, name, area, address, phone, plan, rate_per_token) VALUES ($1,$2,$3,$4,$5,$6,$7)",
      [hid, d.name, area, address, phone, plan, rate]);
    await client.query("UPDATE directory_facilities SET platform_hospital_id=$1, updated_at=now() WHERE id=$2", [hid, id]);
    await client.query("COMMIT");
    bust();
    res.status(201).json({ ok: true, hospitalId: hid, plan });
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch (_) {}
    console.error("[directory add-to-platform]", e.message);
    res.status(500).json({ error: "Could not add hospital" });
  } finally {
    client.release();
  }
});

// ── Admin: link a listing to a hospital that is already on Doctor Booked ─────
router.post("/:id/link", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const hospitalId = String((req.body && req.body.hospitalId) || "").trim();
  if (!Number.isInteger(id) || !hospitalId) return res.status(400).json({ error: "id and hospitalId are required" });
  try {
    await ready;
    const { rows: h } = await pool.query("SELECT id FROM hospitals WHERE id=$1", [hospitalId]);
    if (!h[0]) return res.status(404).json({ error: "Hospital not found" });
    const { rows } = await pool.query("SELECT facility_type, platform_hospital_id FROM directory_facilities WHERE id=$1", [id]);
    if (!rows[0]) return res.status(404).json({ error: "Listing not found" });
    if (rows[0].facility_type !== "hospital") return res.status(400).json({ error: "Only hospitals can be linked" });
    if (rows[0].platform_hospital_id) return res.status(409).json({ error: "Listing is already linked", hospitalId: rows[0].platform_hospital_id });
    await pool.query("UPDATE directory_facilities SET platform_hospital_id=$1, updated_at=now() WHERE id=$2", [hospitalId, id]);
    bust();
    res.json({ ok: true, hospitalId });
  } catch (e) {
    if (e.code === "23505") return res.status(409).json({ error: "That hospital is already linked to another listing" });
    console.error("[directory link]", e.message);
    res.status(500).json({ error: "Could not link" });
  }
});

router.delete("/:id/link", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: "Invalid id" });
  try {
    await ready;
    await pool.query("UPDATE directory_facilities SET platform_hospital_id=NULL, updated_at=now() WHERE id=$1", [id]);
    bust();
    res.json({ ok: true });
  } catch (e) {
    console.error("[directory unlink]", e.message);
    res.status(500).json({ error: "Could not unlink" });
  }
});

module.exports = router;
