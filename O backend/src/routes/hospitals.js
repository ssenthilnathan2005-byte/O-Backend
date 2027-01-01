const staticCache = require("../utils/staticCache");
"use strict";
const cache = require("../utils/cache");
"use strict";
const express = require("express");
const { pool } = require("../db/init");
const { syncPassword } = require("../services/passwordSync");
const { requireAdmin, requireAdminOrHospitalAdmin } = require("../middleware/auth");
const { requireFounderOrAdmin } = require("../middleware/hospitalDeleteAccess");
const { deleteHospital } = require("../services/hospitalDelete");
const { TYPES, isValidType, F: INTAKE_F, getIntakeConfig } = require("../utils/intakeTypes");
const HM = require("../utils/hospitalModules");
const multer  = require("multer");

const router = express.Router();
router.use(staticCache);
const crypto = require("crypto");

// Photos live as base64 text in hospitals.photo_data. Lists never read that column;
// they only get a short version hash and a URL that serves the image separately.
const PHOTO_COLS = "CASE WHEN photo_data IS NOT NULL AND photo_data <> '' THEN left(md5(photo_data),10) END AS photo_v";
function hasPhoto(r) { return !!(r.photo_v || r.photo_data); }
function photoEndpoint(r, req) {
  const v = r.photo_v || crypto.createHash("md5").update(r.photo_data, "utf8").digest("hex").slice(0, 10);
  const proto = req.headers["x-forwarded-proto"] || req.protocol || "https";
  const host  = req.headers["x-forwarded-host"] || req.headers.host || "";
  return proto + "://" + host + req.baseUrl + "/" + r.id + "/photo?v=" + v;
}
const photoMem = new Map(); // hospital id -> { v, type, buf }
const sharp = require("sharp");
// Shrink uploaded photos so every later read from Supabase is small.
async function shrinkToDataUrl(buf, mimetype) {
  try {
    const out = await sharp(buf).rotate()
      .resize({ width: 800, withoutEnlargement: true })
      .flatten({ background: "#ffffff" })
      .jpeg({ quality: 60, mozjpeg: true }).toBuffer();
    if (out.length < buf.length) return "data:image/jpeg;base64," + out.toString("base64");
  } catch (e) {
    console.error("[hospitals photo] shrink failed, keeping original:", e.message);
  }
  return "data:" + mimetype + ";base64," + buf.toString("base64");
}
async function shrinkDataUrl(dataUrl) {
  const m = /^data:([^;,]+);base64,([\s\S]*)$/.exec(dataUrl);
  if (!m) return dataUrl;
  return shrinkToDataUrl(Buffer.from(m[2], "base64"), m[1]);
}
// Put a freshly saved photo straight into the memory cache (no re-read from Supabase).
function seedPhotoCache(id, dataUrl) {
  const m = /^data:([^;,]+);base64,([\s\S]*)$/.exec(dataUrl);
  if (!m) { photoMem.delete(String(id)); return; }
  photoMem.set(String(id), {
    v: crypto.createHash("md5").update(dataUrl, "utf8").digest("hex").slice(0, 10),
    type: m[1], buf: Buffer.from(m[2], "base64"),
  });
}


const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: (Number(process.env.MAX_FILE_SIZE_MB) || 5) * 1024 * 1024 },
  fileFilter: (_req, file, cb) =>
    file.mimetype.startsWith("image/") ? cb(null, true) : cb(new Error("Images only")),
});

// includePhoto=false skips the (potentially huge) base64 photo_data blob —
// used for list views where we don't want to drag megabytes per row.
async function row2hospital(r, req, includePhoto = true) {
  if (!r) return null;
  const { rows } = await pool.query("SELECT COUNT(*) as c FROM doctors WHERE hospital_id=$1", [r.id]);
  const doctorCount = Number(rows[0].c);

  let photoUrl = null;
  if (includePhoto && hasPhoto(r)) {
    photoUrl = photoEndpoint(r, req);
  } else if (r.photo_url) {
    if (r.photo_url.startsWith("http")) {
      photoUrl = r.photo_url;
    } else {
      const proto = req.headers["x-forwarded-proto"] || req.protocol || "https";
      const host  = req.headers["x-forwarded-host"] || req.headers.host || "";
      photoUrl = `${proto}://${host}${r.photo_url}`;
    }
  }

  return {
    id: r.id, name: r.name, area: r.area,
    address: r.address || "", phone: r.phone || "",
    rating: r.rating, gradient: r.gradient,
    photoUrl,
    isFree: r.is_free === 1,
    hasPharmacy: r.has_pharmacy === 1,
    ...(r.hospital_type ? { hospitalType: r.hospital_type } : {}),
    website: r.website || "",
    plan: r.plan || "premium",
    ratePerToken: r.rate_per_token != null ? Number(r.rate_per_token) : 15,
    doctorCount,
  };
}


// ── Simple in-memory cache for hospital list ───────────────────────────────
// Hospitals rarely change, so we cache for 60s to avoid hitting the DB
// (which requires a network round-trip to Supabase Tokyo) on every request.
let hospitalListCache = null;
let hospitalListCacheTime = 0;
const HOSPITAL_CACHE_TTL_MS = 300000; // 5 min cache


function invalidateHospitalCache() {
  hospitalListCache = null;
}

// ── GET all hospitals ─────────────────────────────────────────────────────────
// Excludes photo_data (big base64 blob) — this was the main lag/egress cause.
router.get("/", async (req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    const now = Date.now();
    if (hospitalListCache && (now - hospitalListCacheTime) < HOSPITAL_CACHE_TTL_MS) {
      return res.json(hospitalListCache);
    }

    const { rows } = await pool.query(
      "SELECT id, name, area, address, phone, rating, gradient, photo_url, " + PHOTO_COLS + ", is_free, has_pharmacy, hospital_type, plan, rate_per_token, website FROM hospitals ORDER BY name ASC"
    );

    // Batch doctor counts in ONE query instead of one query per hospital (fixes N+1)
    const { rows: countRows } = await pool.query(
      "SELECT hospital_id, COUNT(*) as c FROM doctors GROUP BY hospital_id"
    );
    const countMap = {};
    countRows.forEach(cr => { countMap[cr.hospital_id] = Number(cr.c); });

    // Patient review ratings (average + count). No table yet / no reviews -> no rating.
    const ratingMap = {};
    try {
      const { rows: rr } = await pool.query(
        "SELECT hospital_id, ROUND(AVG(rating), 1) AS avg, COUNT(*) AS c FROM hospital_reviews WHERE status = 'submitted' GROUP BY hospital_id"
      );
      rr.forEach(x => { ratingMap[x.hospital_id] = { avg: Number(x.avg), count: Number(x.c) }; });
    } catch (_) { /* hospital_reviews not created yet */ }

    const result = rows.map(r => {
      let photoUrl = null;
      if (hasPhoto(r)) {
        photoUrl = photoEndpoint(r, req);
      } else if (r.photo_url) {
        if (r.photo_url.startsWith("http")) {
          photoUrl = r.photo_url;
        } else {
          const proto = req.headers["x-forwarded-proto"] || req.protocol || "https";
          const host  = req.headers["x-forwarded-host"] || req.headers.host || "";
          photoUrl = `${proto}://${host}${r.photo_url}`;
        }
      }
      return {
        id: r.id, name: r.name, area: r.area,
        address: r.address || "", phone: r.phone || "",
        rating: r.rating, gradient: r.gradient,
        photoUrl,
        isFree: r.is_free === 1,
        hasPharmacy: r.has_pharmacy === 1,
    ...(r.hospital_type ? { hospitalType: r.hospital_type } : {}),
        website: r.website || "",
        plan: r.plan || "premium",
        ratePerToken: r.rate_per_token != null ? Number(r.rate_per_token) : 15,
        doctorCount: countMap[r.id] || 0,
        reviewRating: ratingMap[r.id] ? ratingMap[r.id].avg : null,
        reviewCount: ratingMap[r.id] ? ratingMap[r.id].count : 0,
      };
    });

    hospitalListCache = result;
    hospitalListCacheTime = Date.now();
    res.set("Cache-Control", "no-store");
    res.json(result);
  } catch (err) {
    console.error("[hospitals GET /]", err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── GET single hospital ───────────────────────────────────────────────────────
// Full photo included here — it's just one row, not a big deal.
// GET one hospital photo: read from Supabase once, then served from memory + browser cache
router.get("/:id/photo", async (req, res) => {
  try {
    const wantV = req.query.v ? String(req.query.v) : null;
    let entry = photoMem.get(req.params.id);
    if (!entry) {
      const { rows } = await pool.query("SELECT photo_data FROM hospitals WHERE id=$1", [req.params.id]);
      const raw = rows[0] && rows[0].photo_data;
      const mm = raw && /^data:([^;,]+);base64,([\s\S]*)$/.exec(raw);
      if (!mm) return res.status(404).end();
      const v = crypto.createHash("md5").update(raw, "utf8").digest("hex").slice(0, 10);
      entry = { v, type: mm[1], buf: Buffer.from(mm[2], "base64") };
      photoMem.set(req.params.id, entry);
    }
    if (req.headers["if-none-match"] === '"' + entry.v + '"') return res.status(304).end();
    res.set("Content-Type", entry.type);
    res.set("Cache-Control", "public, max-age=31536000, immutable");
    res.set("Cross-Origin-Resource-Policy", "cross-origin");
    res.set("ETag", '"' + entry.v + '"');
    res.send(entry.buf);
  } catch (err) {
    console.error("[hospitals photo GET]", err.message);
    res.status(500).end();
  }
});

router.get("/:id", async (req, res) => {
  try {
    const { rows } = await pool.query("SELECT id, name, area, address, phone, rating, gradient, photo_url, " + PHOTO_COLS + ", is_free, has_pharmacy, hospital_type, plan, rate_per_token, website FROM hospitals WHERE id=$1", [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: "Hospital not found" });
    res.json(await row2hospital(rows[0], req, true));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST create hospital ──────────────────────────────────────────────────────
router.post("/", requireAdmin, async (req, res) => {
  try {
    const { name, area, address = "", phone = "", gradient = "from-slate-400 to-slate-600", loginId, plan } = req.body;
    if (!name || !area) return res.status(400).json({ error: "name and area are required" });
    if (plan === "basic" && loginId) return res.status(400).json({ error: "Basic plan hospitals do not get a Hospital Admin login. Choose Premium to create one." });

    if (loginId) {
      const lid = String(loginId).trim();
      if (!/^[A-Za-z0-9]{2,12}$/.test(lid)) return res.status(400).json({ error: "Login ID must be 2-12 letters or digits, no spaces or symbols" });
      const { rows: taken } = await pool.query(
        "SELECT 1 FROM (SELECT login_id AS c FROM hospitals UNION ALL SELECT code FROM doctors UNION ALL SELECT code FROM pharmacy_staff UNION ALL SELECT nurse_code FROM nurses UNION ALL SELECT code FROM front_office_staff UNION ALL SELECT code FROM hospital_lab_staff UNION ALL SELECT login_id FROM labs) t WHERE LOWER(c)=LOWER($1) OR LOWER(c) LIKE LOWER($1) || 'd%' LIMIT 1", [lid]);
      if (taken[0]) {
        const m = /^(.*?)(\d*)$/.exec(lid);
        return res.status(409).json({ error: "Login ID '" + lid + "' is already in use. Try '" + m[1] + (Number(m[2] || 0) + 1) + "'." });
      }
    }
    const id = `h_${Date.now()}`;
    const planVal = plan === "basic" ? "basic" : "premium";
    const rateVal = planVal === "basic" ? 8 : 15;
    await pool.query(
      "INSERT INTO hospitals (id, name, area, address, phone, gradient, plan, rate_per_token) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
      [id, name, area, address, phone, gradient, planVal, rateVal]
    );

    // Optional: create a hospital_admin login for this hospital right away.
    // The account starts with no password (first_login=1) — the hospital
    // staff sets their own password the first time they log in with loginId.
    if (loginId) {
      const trimmedLoginId = String(loginId).trim();
      const { rows: existing } = await pool.query("SELECT id FROM hospitals WHERE login_id=$1", [trimmedLoginId]);
      if (existing[0]) return res.status(409).json({ error: "Login ID already taken" });

      const adminUserId = `ha_${Date.now()}`;
      await pool.query(
        "INSERT INTO users (id, name, password, role, first_login) VALUES ($1,$2,$3,'hospital_admin',1)",
        [adminUserId, `${name} Admin`, ""]
      );
      await pool.query("UPDATE hospitals SET login_id=$1, admin_user_id=$2 WHERE id=$3", [trimmedLoginId, adminUserId, id]);
    }

    const { rows } = await pool.query("SELECT id, name, area, address, phone, rating, gradient, photo_url, login_id, " + PHOTO_COLS + ", is_free, has_pharmacy, plan, rate_per_token, website FROM hospitals WHERE id=$1", [id]);
    invalidateHospitalCache();
    res.status(201).json({ ...(await row2hospital(rows[0], req, true)), loginId: rows[0].login_id || null });
  } catch (err) {
    console.error("[hospitals POST]", err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── GET hospital admin login info (super admin only) ──────────────────────────
router.get("/:id/admin-info", requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT h.login_id, h.admin_user_id, u.first_login
       FROM hospitals h LEFT JOIN users u ON u.id = h.admin_user_id
       WHERE h.id=$1`,
      [req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: "Hospital not found" });
    const r = rows[0];
    res.json({
      loginId: r.login_id || null,
      hasAdminAccount: !!r.admin_user_id,
      firstLogin: r.first_login === 1,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST reset hospital admin credentials (super admin only) ──────────────────
// Forces the hospital admin back into "set a new password" mode — useful if
// they're locked out or the login was compromised. Optionally rotates loginId.
router.post("/:id/reset-login", requireAdmin, async (req, res) => {
  try {
    const { rows: hospRows } = await pool.query("SELECT * FROM hospitals WHERE id=$1", [req.params.id]);
    const hospital = hospRows[0];
    if (!hospital) return res.status(404).json({ error: "Hospital not found" });

    if (hospital.plan === "basic") return res.status(403).json({ error: "Basic plan hospitals do not get a Hospital Admin login. Switch the plan to Premium first." });
    const { newLoginId } = req.body;
    if (newLoginId) {
      const trimmed = String(newLoginId).trim();
      const { rows: dup } = await pool.query("SELECT id FROM hospitals WHERE login_id=$1 AND id<>$2", [trimmed, hospital.id]);
      if (dup[0]) return res.status(409).json({ error: "Login ID already taken" });
      await pool.query("UPDATE hospitals SET login_id=$1 WHERE id=$2", [trimmed, hospital.id]);
    }

    if (!hospital.admin_user_id) {
      const adminUserId = `ha_${Date.now()}`;
      await pool.query(
        "INSERT INTO users (id, name, password, role, first_login) VALUES ($1,$2,$3,'hospital_admin',1)",
        [adminUserId, `${hospital.name} Admin`, ""]
      );
      await pool.query("UPDATE hospitals SET admin_user_id=$1 WHERE id=$2", [adminUserId, hospital.id]);
      await syncPassword({ type: "hospital_admin", id: adminUserId, hospitalId: hospital.id, plain: null, action: "create", actorId: req.user && req.user.id });
    } else {
      await pool.query("UPDATE users SET password='', first_login=1 WHERE id=$1", [hospital.admin_user_id]);
      await syncPassword({ type: "hospital_admin", id: hospital.admin_user_id, hospitalId: hospital.id, plain: null, action: "reset", actorId: req.user && req.user.id });
    }

    const { rows } = await pool.query("SELECT login_id, admin_user_id FROM hospitals WHERE id=$1", [hospital.id]);
    invalidateHospitalCache();
    const setupCode = rows[0].admin_user_id ? await require("../utils/setupCode").issue(rows[0].admin_user_id) : null;
    res.json({ loginId: rows[0].login_id, hasAdminAccount: !!rows[0].admin_user_id, setupCode });
  } catch (err) {
    console.error("[hospitals reset-login]", err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── PATCH update hospital ─────────────────────────────────────────────────────
router.patch("/:id", requireAdmin, async (req, res) => {
  try {
    const { rows: existingRows } = await pool.query("SELECT id FROM hospitals WHERE id=$1", [req.params.id]);
    if (!existingRows[0]) return res.status(404).json({ error: "Hospital not found" });

    const { name, area, address, phone, isFree, hasPharmacy, plan, ratePerToken } = req.body;
    const newPlan = plan === "basic" || plan === "premium" ? plan : null;
    const customRate = ratePerToken !== undefined && ratePerToken !== null && ratePerToken !== "" && !isNaN(Number(ratePerToken)) ? Number(ratePerToken) : null;
    const newRate = customRate !== null ? customRate : (newPlan === "basic" ? 8 : newPlan === "premium" ? 15 : null);
    await pool.query(
      `UPDATE hospitals SET name=COALESCE($1,name), area=COALESCE($2,area),
       address=COALESCE($3,address), phone=COALESCE($4,phone), is_free=COALESCE($5,is_free),
       has_pharmacy=COALESCE($6,has_pharmacy),
       plan=COALESCE($8,plan), rate_per_token=COALESCE($9,rate_per_token)
       WHERE id=$7`,
      [
        name || null,
        area || null,
        address ?? null,
        phone ?? null,
        isFree !== undefined ? (isFree ? 1 : 0) : null,
        hasPharmacy !== undefined ? (hasPharmacy ? 1 : 0) : null,
        req.params.id,
        newPlan,
        newRate,
      ]
    );

    const { rows } = await pool.query("SELECT id, name, area, address, phone, rating, gradient, photo_url, login_id, " + PHOTO_COLS + ", is_free, has_pharmacy, plan, rate_per_token, website FROM hospitals WHERE id=$1", [req.params.id]);
    cache.clear("plan:" + req.params.id);
    invalidateHospitalCache();
    res.json(await row2hospital(rows[0], req, true));
  } catch (err) {
    console.error("[hospitals PATCH]", err.message);
    res.status(500).json({ error: err.message });
  }
});


// ── PATCH toggle pharmacy (hospital-admin) ────────────────────────────────────
router.patch("/:id/pharmacy-toggle", requireAdminOrHospitalAdmin, async (req, res) => {
  try {
    const { hasPharmacy } = req.body;
    if (req.user.role === "hospital_admin" && req.user.hospitalId !== req.params.id)
      return res.status(403).json({ error: "You can only update your own hospital" });
    await pool.query(
      "UPDATE hospitals SET has_pharmacy=$1 WHERE id=$2",
      [hasPharmacy ? 1 : 0, req.params.id]
    );
    invalidateHospitalCache();
    res.json({ success: true, hasPharmacy: !!hasPharmacy });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── intake config (hospital type + which front desk fields are on) ───────────
router.get("/:id/intake-config", requireAdminOrHospitalAdmin, async (req, res) => {
  try {
    if (req.user.role === "hospital_admin" && req.user.hospitalId !== req.params.id)
      return res.status(403).json({ error: "You can only view your own hospital" });
    const { rows } = await pool.query("SELECT hospital_type, intake_fields FROM hospitals WHERE id=$1", [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: "Hospital not found" });
    const cfg = getIntakeConfig(rows[0].hospital_type, rows[0].intake_fields);
    res.json({
      type: cfg.type, label: cfg.label, fields: cfg.fields, allFields: cfg.allFields,
      customised: Array.isArray(rows[0].intake_fields),
      types: Object.keys(TYPES).map((k) => ({ key: k, label: TYPES[k].label, fields: TYPES[k].fields })),
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.patch("/:id/intake-config", requireAdminOrHospitalAdmin, async (req, res) => {
  try {
    if (req.user.role === "hospital_admin" && req.user.hospitalId !== req.params.id)
      return res.status(403).json({ error: "You can only update your own hospital" });
    const { rows } = await pool.query("SELECT hospital_type, intake_fields FROM hospitals WHERE id=$1", [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: "Hospital not found" });
    const { hospitalType, fields } = req.body || {};
    let newType = rows[0].hospital_type || "general";
    let newFields = rows[0].intake_fields === undefined ? null : rows[0].intake_fields;
    if (hospitalType !== undefined) {
      if (!isValidType(hospitalType)) return res.status(400).json({ error: "Unknown hospital type" });
      if (hospitalType !== newType && fields === undefined) newFields = null; // new type: back to its defaults
      newType = hospitalType;
    }
    if (fields !== undefined) {
      if (fields === null) newFields = null; // reset to type defaults
      else if (Array.isArray(fields)) {
        newFields = fields.filter((k) => typeof k === "string" && INTAKE_F[k]);
        if (!newFields.length) return res.status(400).json({ error: "Keep at least one field on" });
      } else return res.status(400).json({ error: "fields must be a list or null" });
    }
    await pool.query("UPDATE hospitals SET hospital_type=$1, intake_fields=$2::jsonb WHERE id=$3",
      [newType, newFields === null ? null : JSON.stringify(newFields), req.params.id]);
    if (rows[0].hospital_type !== newType) {
      await pool.query("UPDATE hospitals SET modules=NULL WHERE id=$1", [req.params.id]);
    }
    HM.clearModulesCache(req.params.id);
    invalidateHospitalCache();
    const cfg = getIntakeConfig(newType, newFields);
    res.json({ success: true, type: cfg.type, label: cfg.label, fields: cfg.fields, customised: Array.isArray(newFields) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── modules (which optional parts of the hospital console are on) ─────────────
router.get("/:id/modules", requireAdminOrHospitalAdmin, async (req, res) => {
  try {
    if (req.user.role === "hospital_admin" && req.user.hospitalId !== req.params.id)
      return res.status(403).json({ error: "You can only view your own hospital" });
    const { rows } = await pool.query("SELECT hospital_type, modules FROM hospitals WHERE id=$1", [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: "Hospital not found" });
    const type = isValidType(rows[0].hospital_type) ? rows[0].hospital_type : "general";
    res.json({
      type,
      modules: HM.resolveModules(type, rows[0].modules),
      customised: Array.isArray(rows[0].modules),
      catalog: Object.keys(HM.MODULES).map((k) => ({ key: k, label: HM.MODULES[k].label })),
      defaults: HM.TYPE_MODULES,
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.patch("/:id/modules", requireAdminOrHospitalAdmin, async (req, res) => {
  try {
    if (req.user.role === "hospital_admin" && req.user.hospitalId !== req.params.id)
      return res.status(403).json({ error: "You can only update your own hospital" });
    const { rows } = await pool.query("SELECT hospital_type FROM hospitals WHERE id=$1", [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: "Hospital not found" });
    const { modules } = req.body || {};
    let val = null;
    if (modules === null) val = null;
    else if (Array.isArray(modules)) val = JSON.stringify(modules.filter((k) => typeof k === "string" && HM.MODULES[k]));
    else return res.status(400).json({ error: "modules must be a list or null" });
    await pool.query("UPDATE hospitals SET modules=$1::jsonb WHERE id=$2", [val, req.params.id]);
    HM.clearModulesCache(req.params.id);
    invalidateHospitalCache();
    const type = isValidType(rows[0].hospital_type) ? rows[0].hospital_type : "general";
    res.json({ success: true, type, modules: HM.resolveModules(type, val === null ? null : JSON.parse(val)), customised: val !== null });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// PATCH hospital website (hospital-admin can edit own hospital only)
router.patch("/:id/website", requireAdminOrHospitalAdmin, async (req, res) => {
  try {
    if (req.user.role === "hospital_admin" && req.user.hospitalId !== req.params.id)
      return res.status(403).json({ error: "You can only update your own hospital" });
    let raw = typeof req.body.website === "string" ? req.body.website.trim() : "";
    let website = null;
    if (raw) {
      if (!/^https?:\/\//i.test(raw)) raw = "https://" + raw;
      let u;
      try { u = new URL(raw); } catch { return res.status(400).json({ error: "Enter a valid website URL" }); }
      if ((u.protocol !== "http:" && u.protocol !== "https:") || !u.hostname.includes(".") || raw.length > 300)
        return res.status(400).json({ error: "Enter a valid website URL" });
      website = u.toString();
    }
    const r = await pool.query("UPDATE hospitals SET website=$1 WHERE id=$2", [website, req.params.id]);
    if (!r.rowCount) return res.status(404).json({ error: "Hospital not found" });
    invalidateHospitalCache();
    res.json({ success: true, website: website || "" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST upload hospital photo ────────────────────────────────────────────────
router.post("/:id/photo", requireAdmin, upload.single("photo"), async (req, res) => {
  try {
    const { rows } = await pool.query("SELECT id FROM hospitals WHERE id=$1", [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: "Hospital not found" });
    if (!req.file) return res.status(400).json({ error: "No file uploaded" });

    const base64 = await shrinkToDataUrl(req.file.buffer, req.file.mimetype);

    await pool.query("UPDATE hospitals SET photo_data=$1, photo_url=NULL WHERE id=$2", [base64, req.params.id]); seedPhotoCache(req.params.id, base64); invalidateHospitalCache();

    console.log(`[hospitals photo] saved base64 for id=${req.params.id} size=${req.file.size} bytes`);
    invalidateHospitalCache();
    res.json({ photoUrl: base64 });
  } catch (err) {
    console.error("[hospitals photo]", err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── POST accept base64 photo directly (from frontend FileReader) ──────────────
router.post("/:id/photo-base64", requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query("SELECT id FROM hospitals WHERE id=$1", [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: "Hospital not found" });

    let { base64 } = req.body;
    if (!base64 || !base64.startsWith("data:image/"))
      return res.status(400).json({ error: "Invalid base64 image data" });
    base64 = await shrinkDataUrl(base64);

    await pool.query("UPDATE hospitals SET photo_data=$1, photo_url=NULL WHERE id=$2", [base64, req.params.id]); seedPhotoCache(req.params.id, base64); invalidateHospitalCache();
    console.log(`[hospitals photo-base64] saved for id=${req.params.id}`);
    invalidateHospitalCache();
    res.json({ photoUrl: base64 });
  } catch (err) {
    console.error("[hospitals photo-base64]", err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── DELETE hospital ───────────────────────────────────────────────────────────
router.delete("/:id", requireFounderOrAdmin, async (req, res) => {
  const hid = req.params.id;
  try {
    const result = await deleteHospital(pool, hid);
    if (!result.ok) {
      console.log("[hospitals DELETE] refused", result.status, result.error, "role=" + (req.user && req.user.role));
      return res.status(result.status).json({ error: result.error });
    }
    photoMem.delete(String(hid));
    invalidateHospitalCache();
    res.json({ success: true });
  } catch (err) {
    console.error("[hospitals DELETE]", err.message);
    res.status(500).json({ error: err.message });
  }
});

router.invalidateHospitalCache = invalidateHospitalCache;
module.exports = router;
