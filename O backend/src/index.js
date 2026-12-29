"use strict";
require("./instrument");
const Sentry = require("@sentry/node");
require("dotenv").config();
const express    = require("express");
const http       = require("http");
const cors       = require("cors");
const helmet     = require("helmet");
const morgan     = require("morgan");
const rateLimit  = require("express-rate-limit");
const compression = require("compression");
const path       = require("path");
const fs         = require("fs");

const { pool, init } = require("./db/init");
const { setupWebSocket } = require("./services/ws");
const { startScheduler, expireStaleBookings } = require("./services/scheduler");

// ── Global crash guards ───────────────────────────────────────────────────────
process.on("uncaughtException", (err) => {
  console.error("[CRASH] uncaughtException:", err.message, err.stack);
  // Log but don't exit — keeps WS connections alive
});
process.on("unhandledRejection", (reason) => {
  console.error("[CRASH] unhandledRejection:", reason);
});

const authRoutes     = require("./routes/auth");
const hospitalRoutes = require("./routes/hospitals");
const doctorRoutes   = require("./routes/doctors");
const bookingRoutes  = require("./routes/bookings");
const tokenRoutes    = require("./routes/tokens");
const patientRoutes  = require("./routes/patients");
const paymentRoutes  = require("./routes/payments");
const pushRoutes = require("./routes/push");
const chatRoutes = require("./routes/chat");
const adminCleanupRoutes = require("./routes/admin");
const pharmacyOwnerRoutes = require("./routes/pharmacy_owner");
const pharmaciesPublicRoutes = require("./routes/pharmacies_public");
const ambulanceRoutes = require("./routes/ambulance");
const labRoutes = require("./routes/labs");
const presetRoutes = require("./routes/prescription_presets");

const app  = express();
const PORT = process.env.PORT || 4000;

// ── Trust Railway's proxy (fixes req.ip for rate limiting) ────────────────────
app.set("trust proxy", 1);

// ── Compression (reduces bandwidth by ~70%) ───────────────────────────────────
app.use(compression({
  level: 6,
  threshold: 1024, // only compress responses > 1KB
  filter: (req, res) => {
    if (req.headers["x-no-compression"]) return false;
    return compression.filter(req, res);
  },
}));

// ── Security headers ──────────────────────────────────────────────────────────
app.use(helmet({
  crossOriginResourcePolicy: { policy: "cross-origin" },
  contentSecurityPolicy: false,
}));

// ── CORS ──────────────────────────────────────────────────────────────────────
const ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(",").map(o => o.trim())
  : null; // allow all in dev when env var is not set

const isVercelPreview = (origin = "") =>
  /^https:\/\/current-frontend-[a-z0-9]+-sn472390bme26-archs-projects\.vercel\.app$/i.test(origin);

const isCodespacesOrigin = (origin = "") => {
  // Example: https://my-space-4000.app.github.dev
  return /^https:\/\/[a-z0-9-]+-\d+\.app\.github\.dev$/i.test(origin);
};

if (!ALLOWED_ORIGINS && require("./utils/secrets").isProduction) {
  console.warn("[SECURITY] ALLOWED_ORIGINS is not set - CORS is open to every origin. Set it on the server.");
}

const corsOptions = {
  origin: (origin, callback) => {
    // Allow server-to-server/health checks without Origin header.
    if (!origin) return callback(null, true);
    if (!ALLOWED_ORIGINS) return callback(null, true);
    if (ALLOWED_ORIGINS.includes(origin) || isCodespacesOrigin(origin) || isVercelPreview(origin)) {
      return callback(null, true);
    }
    console.log("[CORS] blocked origin:", origin);
    return callback(new Error("CORS origin not allowed"));
  },
  credentials: true,
  methods: ["GET","POST","PATCH","PUT","DELETE","OPTIONS"],
  allowedHeaders: ["Content-Type","Authorization","X-Requested-With"],
  optionsSuccessStatus: 200,
  maxAge: 7200,
};
app.use(cors(corsOptions));
app.options("*", cors(corsOptions));

// ── Body parsing ──────────────────────────────────────────────────────────────
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));

// ── Logging ───────────────────────────────────────────────────────────────────
app.use(morgan(process.env.NODE_ENV === "production" ? "combined" : "dev", {
  skip: (req) => req.path === "/api/health",
}));

// ── Rate limiting ─────────────────────────────────────────────────────────────
// Global: 3000 req / 15 min per IP
const apiCache = require("./utils/apiCache");
app.use(apiCache.invalidateOnWrite);
app.use("/api/", rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 3000, // raised from 500 — shared IPs (college/hospital WiFi) + 10s polling can legitimately exceed the old limit
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests — please slow down." },
  skip: (req) => req.method === "OPTIONS",
  keyGenerator: (req) => req.headers["cf-connecting-ip"] || req.ip || "unknown",
}));

// Auth: strict to prevent brute force
app.use("/api/auth/", rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  skipSuccessfulRequests: true,
  message: { error: "Too many login attempts — try again in 15 minutes." },
  skip: (req) => req.method === "OPTIONS",
  keyGenerator: (req) => req.headers["cf-connecting-ip"] || req.ip || "unknown",
}));

// Payments: strict to prevent abuse
app.use("/api/payments/", rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: { error: "Too many payment requests — please slow down." },
  skip: (req) => req.method === "OPTIONS",
  keyGenerator: (req) => req.headers["cf-connecting-ip"] || req.ip || "unknown",
}));

// Staff logins: only failed attempts count
app.use(["/api/front-office/login", "/api/hospital-lab-staff/login", "/api/insurance-desk-staff/login", "/api/pharmacy-owner/login"], rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  skipSuccessfulRequests: true,
  message: { error: "Too many login attempts — try again in 15 minutes." },
  skip: (req) => req.method !== "POST",
  keyGenerator: (req) => req.headers["cf-connecting-ip"] || req.ip || "unknown",
}));

// ── Static uploads ────────────────────────────────────────────────────────────
const UPLOAD_DIR = path.resolve(process.env.UPLOAD_DIR || "./uploads");
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });
app.use("/uploads", express.static(UPLOAD_DIR, {
  maxAge: "7d",
  etag: true,
  lastModified: true,
}));

// ── API routes ────────────────────────────────────────────────────────────────
// Central audit log: records every change made by hospital staff (Activity Monitor)
app.use("/api", require("./services/activityRecorder").activityRecorder());
app.use("/api/my-modules", require("./routes/my_modules"));
app.use("/api", require("./middleware/moduleGate"));
app.use("/api/auth",      authRoutes);
const nurseRoutes = require("./routes/nurses");
app.use("/api/auth/nurse", nurseRoutes.authRouter);
app.use("/api/nurses", nurseRoutes.adminRouter);
app.use("/api/hospitals", hospitalRoutes);
app.use("/api/doctors",   doctorRoutes);
app.use("/api/doctors",   require("./routes/wait_time"));
app.use("/api/bookings", apiCache.cacheGet(120000));
app.use("/api/bookings",  bookingRoutes);
app.use("/api/tokens",    tokenRoutes);
app.use("/api/patients", apiCache.cacheGet(300000, (r) => r.path === "/"));
app.use("/api/patients",  patientRoutes);
app.use("/api/family-members", require("./routes/family_members"));
app.use("/api/reviews", require("./routes/reviews"));
app.use("/api/recovery", require("./routes/recovery_checkin"));
app.use("/api/self-checkin", require("./routes/self_checkin"));
app.use("/api/payments",  paymentRoutes);
app.use("/api/push", pushRoutes);
app.use("/api/care", require("./routes/care"));
app.use("/api/chat", chatRoutes);
app.use("/api/admin/cleanup", adminCleanupRoutes);
const doctorExportRoutes = require("./routes/doctor_exports");
app.use("/api/doctor", doctorExportRoutes);
const doctorHistoryRoutes = require("./routes/doctor_history");
app.use("/api/doctor", doctorHistoryRoutes);
// ABDM opt-in (off by default per hospital)
app.use("/api/abdm", require("./abdm/callback"));
app.use("/api/abdm", require("./abdm/optin")({ pool, requireAuth: require("./middleware/auth").requireAuth }));
// ABDM FHIR export (read-only)
app.use("/api/abdm", require("./abdm/fhir-route"));
app.use("/api/abdm", require("./abdm/abha-route"));
const hospitalExportRoutes = require("./routes/hospital_exports");
const pharmacyRoutes = require("./routes/pharmacy");
const inwardRoutes   = require("./routes/inward");
const wardsRoutes    = require("./routes/wards");
const hrRoutes       = require("./routes/hr");
const inventoryRoutes = require("./routes/inventory");
const hospitalLabRoutes = require("./routes/hospital_lab");
const nursingRoutes = require("./routes/nursing");
app.use("/api/hospital", hospitalExportRoutes);
app.use("/api/hospital-range-export", require("./routes/range_exports"));
app.use("/api/pharmacy", pharmacyRoutes);
app.use("/api/pharmacy-owner", pharmacyOwnerRoutes);
app.use("/api/pharmacies", pharmaciesPublicRoutes);
app.use("/api/inward", inwardRoutes);
app.use("/api/wards", wardsRoutes);
app.use("/api/bed-bookings", require("./routes/bed_bookings"));
app.use("/api/directory", require("./routes/directory"));
app.use("/api/ipd-billing", require("./routes/ipd_billing"));
app.use("/api/hr", hrRoutes);
app.use("/api/employees", require("./routes/employees"));
app.use("/api/inventory", inventoryRoutes);
app.use("/api/hospital-lab", hospitalLabRoutes);
app.use("/api/hospital-lab", require("./routes/hospital_lab_public"));
app.use("/api/hospital-lab-staff", require("./routes/hospital_lab_staff"));
app.use("/api/insurance-desk-staff", require("./routes/insurance_desk_staff"));
app.use("/api/insurance-referrals", require("./routes/insurance_referrals"));
app.use("/api/nursing", nursingRoutes);
app.use("/api/prescriptions", pharmacyRoutes);
app.use("/api/ambulance", ambulanceRoutes);
app.use("/api/labs", labRoutes);
app.use("/api/prescription-presets", presetRoutes);
// Device integrations (fingerprint/ID-card machines) are disabled: attendance is manual now.
// app.use("/api/hospital-integrations", require("./routes/hospital_integrations"));
app.use("/api/staff-attendance", require("./routes/staff_attendance"));
app.use("/api/dashboard", require("./routes/dashboard_kpis"));
app.use("/api/insurance", require("./routes/insurance"));
app.use("/api/insurance", require("./routes/insurance_preauth"));
app.use("/api/insurance", require("./routes/insurance_forms"));
app.use("/api/insurance", require("./routes/insurance_claims"));
app.use("/api/patient-insurance", require("./routes/insurance_patient"));
app.use("/api/pharmacy-stats", require("./routes/pharmacy_stats"));
app.use("/api/pharmacy-module", require("./routes/pharmacy_module"));
app.use("/api/pharmacy-import", require("./routes/pharmacy_import"));
app.use("/api/voice", require("./routes/voice"));
app.use("/api/front-office", require("./routes/front_office"));
app.use("/api/doctor-vitals", require("./routes/doctor_vitals"));
app.use("/api/permissions", require("./routes/permissions"));
app.use("/api/password-management", require("./routes/passwords"));
app.use("/api/doctor-account", require("./routes/doctor_password"));
app.use("/api/staff-management", require("./routes/staff_management"));
app.use("/api/availability", require("./routes/availability"));
app.use("/api/leaves", require("./routes/leaves"));
app.use("/api", require("./routes/maternity"));
app.use("/api/enquiries", require("./routes/enquiries"));
app.use("/api/deletion-requests", require("./routes/deletion_requests"));
app.use("/api/access-requests", require("./routes/access_requests"));
app.use("/api/activity", require("./routes/activity"));
app.use('/api/app-version', require('./routes/appversion'));

// ── Health check ──────────────────────────────────────────────────────────────
app.get("/api/health", async (_req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ status: "ok" });
  } catch (err) {
    res.status(500).json({ status: "error" });
  }
});

// ── 404 ───────────────────────────────────────────────────────────────────────
app.use((_req, res) => res.status(404).json({ error: "Route not found" }));

// ── Global error handler ──────────────────────────────────────────────────────
Sentry.setupExpressErrorHandler(app);

app.use((err, _req, res, _next) => {
  console.error("[ERROR]", err.message);
  if (!res.headersSent) {
    res.status(err.status || 500).json({
      error: ((err.status && err.status < 500) || !require("./utils/secrets").isProduction) ? (err.message || "Internal server error") : "Internal server error"
    });
  }
});

// ── HTTP + WebSocket server ───────────────────────────────────────────────────
const server = http.createServer(app);

// ── Graceful shutdown ─────────────────────────────────────────────────────────
process.on("SIGTERM", () => {
  console.log("[SHUTDOWN] SIGTERM received — closing server gracefully");
  server.close(async () => {
    console.log("[SHUTDOWN] HTTP server closed");
    await pool.end();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10000); // force exit after 10s
});

// ── Startup: connect + run schema/migrations before accepting traffic ────────
async function start() {
  await init(); // creates tables/migrations on the Supabase Postgres DB

  setupWebSocket(server);
  startScheduler();
  require("./services/wait_alert").start();
  void expireStaleBookings(); // catch up immediately in case the server was down at midnight

  server.maxConnections  = 1000;
  server.keepAliveTimeout = 65000;
  server.headersTimeout   = 66000;

  
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`\n🚀  Doctor Booked API  →  http://0.0.0.0:${PORT}`);
    console.log(`📡  WebSocket          →  ws://0.0.0.0:${PORT}/ws?session=ID`);
    console.log(`🩺  Health             →  http://0.0.0.0:${PORT}/api/health\n`);
  });
}

start().catch((err) => {
  console.error("[FATAL] Failed to start server:", err.message);
  process.exit(1);
});

// Export for graceful shutdown reference
module.exports = server;
