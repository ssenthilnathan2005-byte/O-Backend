"use strict";
const { Pool } = require("pg");
require("dotenv").config();

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error("[FATAL] DATABASE_URL is not set! Add your Supabase connection string to .env");
  process.exit(1);
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: Number(process.env.PG_POOL_MAX) || 10,
  idleTimeoutMillis: 300000,
  keepAlive: true,
  connectionTimeoutMillis: 10000,
});

pool.on("error", (err) => {
  console.error("[DB] Unexpected error on idle client:", err.message);
});

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS users (
    id            TEXT PRIMARY KEY,
    email         TEXT UNIQUE,
    name          TEXT,
    password      TEXT,
    role          TEXT NOT NULL CHECK(role IN ('patient','doctor','admin')),
    phone         TEXT,
    phone_verified INTEGER NOT NULL DEFAULT 0,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS hospitals (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    area        TEXT NOT NULL,
    address     TEXT,
    phone       TEXT,
    rating      REAL NOT NULL DEFAULT 4.0,
    gradient    TEXT NOT NULL DEFAULT 'from-slate-400 to-slate-600',
    photo_url   TEXT,
    is_free     INTEGER NOT NULL DEFAULT 0,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS doctors (
    id                  TEXT PRIMARY KEY,
    user_id             TEXT REFERENCES users(id) ON DELETE SET NULL,
    hospital_id         TEXT NOT NULL REFERENCES hospitals(id) ON DELETE CASCADE,
    code                TEXT UNIQUE NOT NULL,
    name                TEXT NOT NULL,
    specialty           TEXT NOT NULL,
    phone               TEXT,
    bio                 TEXT,
    photo               TEXT,
    price               REAL NOT NULL DEFAULT 10,
    consultation_fee    REAL NOT NULL DEFAULT 10,
    tokens_per_session  INTEGER NOT NULL DEFAULT 20,
    walk_in_interval    INTEGER NOT NULL DEFAULT 5,
    sessions            TEXT NOT NULL DEFAULT 'morning,afternoon',
    session_timings     TEXT,
    is_available        INTEGER NOT NULL DEFAULT 1,
    years_of_experience TEXT,
    education           TEXT,
    languages           TEXT,
    status_override     TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS bookings (
    id                  TEXT PRIMARY KEY,
    patient_id          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    patient_name        TEXT NOT NULL,
    doctor_id           TEXT NOT NULL REFERENCES doctors(id) ON DELETE CASCADE,
    doctor_name         TEXT NOT NULL,
    hospital_name       TEXT NOT NULL,
    date                TEXT NOT NULL,
    session             TEXT NOT NULL,
    token_number        INTEGER NOT NULL,
    session_id          TEXT NOT NULL,
    payment_done        INTEGER NOT NULL DEFAULT 0,
    status              TEXT NOT NULL DEFAULT 'confirmed'
                        CHECK(status IN ('confirmed','completed','unvisited','cancelled')),
    phone               TEXT,
    complaint           TEXT,
    patient_age         INTEGER,
    razorpay_order_id   TEXT,
    razorpay_payment_id TEXT,
    refund_id           TEXT,
    close_reason        TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS token_states (
    session_id      TEXT PRIMARY KEY,
    doctor_id       TEXT NOT NULL,
    date            TEXT NOT NULL,
    session         TEXT NOT NULL,
    token_statuses  TEXT NOT NULL DEFAULT '{}',
    priority_slots  TEXT NOT NULL DEFAULT '{}',
    current_token   INTEGER,
    next_token      INTEGER,
    is_closed       INTEGER NOT NULL DEFAULT 0,
    cancelled_keys  TEXT NOT NULL DEFAULT '[]',
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS otp_pending (
    id          TEXT PRIMARY KEY,
    phone       TEXT NOT NULL,
    otp         TEXT NOT NULL,
    context     TEXT NOT NULL,
    data        TEXT,
    expires_at  BIGINT NOT NULL,
    attempts    INTEGER NOT NULL DEFAULT 0,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS fcm_tokens (
    token       TEXT PRIMARY KEY,
    patient_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS pharmacy_staff (
    id            TEXT PRIMARY KEY,
    hospital_id   TEXT NOT NULL REFERENCES hospitals(id) ON DELETE CASCADE,
    code          TEXT UNIQUE NOT NULL,
    name          TEXT NOT NULL,
    phone         TEXT NOT NULL,
    is_active     INTEGER NOT NULL DEFAULT 1,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS medicines (
    id             TEXT PRIMARY KEY,
    name           TEXT UNIQUE NOT NULL,
    category       TEXT,
    common_dosage  TEXT,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS prescriptions (
    id               TEXT PRIMARY KEY,
    booking_id       TEXT NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
    doctor_id        TEXT NOT NULL REFERENCES doctors(id) ON DELETE CASCADE,
    doctor_name      TEXT NOT NULL,
    patient_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    patient_name     TEXT NOT NULL,
    hospital_id      TEXT NOT NULL REFERENCES hospitals(id) ON DELETE CASCADE,
    hospital_name    TEXT NOT NULL,
    items            TEXT NOT NULL DEFAULT '[]',
    notes            TEXT,
    status           TEXT NOT NULL DEFAULT 'pending'
                     CHECK(status IN ('pending','packed','ready','handed_over')),
    packed_by        TEXT REFERENCES pharmacy_staff(id) ON DELETE SET NULL,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    packed_at        TIMESTAMPTZ,
    ready_at         TIMESTAMPTZ,
    handed_over_at   TIMESTAMPTZ
  );

  CREATE INDEX IF NOT EXISTS idx_bookings_patient     ON bookings(patient_id);
  CREATE INDEX IF NOT EXISTS idx_bookings_session     ON bookings(session_id);
  CREATE INDEX IF NOT EXISTS idx_bookings_doctor      ON bookings(doctor_id);
  CREATE INDEX IF NOT EXISTS idx_bookings_date        ON bookings(date);
  CREATE INDEX IF NOT EXISTS idx_bookings_status      ON bookings(status);
  CREATE INDEX IF NOT EXISTS idx_doctors_hospital     ON doctors(hospital_id);
  CREATE INDEX IF NOT EXISTS idx_doctors_available    ON doctors(is_available);
  CREATE INDEX IF NOT EXISTS idx_token_states_doctor  ON token_states(doctor_id);
  CREATE INDEX IF NOT EXISTS idx_token_states_date    ON token_states(date);
  CREATE INDEX IF NOT EXISTS idx_users_role           ON users(role);
  CREATE INDEX IF NOT EXISTS idx_users_phone          ON users(phone);
  CREATE INDEX IF NOT EXISTS idx_otp_phone            ON otp_pending(phone);
  CREATE INDEX IF NOT EXISTS idx_otp_expires          ON otp_pending(expires_at);
  CREATE INDEX IF NOT EXISTS idx_pharmacy_hospital    ON pharmacy_staff(hospital_id);
  CREATE INDEX IF NOT EXISTS idx_prescriptions_hospital ON prescriptions(hospital_id);
  CREATE INDEX IF NOT EXISTS idx_prescriptions_booking  ON prescriptions(booking_id);
  CREATE INDEX IF NOT EXISTS idx_prescriptions_patient  ON prescriptions(patient_id);
  CREATE INDEX IF NOT EXISTS idx_prescriptions_status   ON prescriptions(status);
`;

const MEDICINE_SEED = [
  ["Paracetamol 500mg", "Analgesic/Antipyretic", "1 tablet, 3x/day"],
  ["Paracetamol 650mg", "Analgesic/Antipyretic", "1 tablet, 3x/day"],
  ["Ibuprofen 400mg", "NSAID", "1 tablet, 2-3x/day after food"],
  ["Aspirin 75mg", "Antiplatelet", "1 tablet, once daily"],
  ["Amoxicillin 500mg", "Antibiotic", "1 capsule, 3x/day for 5-7 days"],
  ["Azithromycin 500mg", "Antibiotic", "1 tablet, once daily for 3 days"],
  ["Ciprofloxacin 500mg", "Antibiotic", "1 tablet, 2x/day for 5 days"],
  ["Doxycycline 100mg", "Antibiotic", "1 capsule, 2x/day"],
  ["Metronidazole 400mg", "Antibiotic/Antiprotozoal", "1 tablet, 3x/day"],
  ["Cetirizine 10mg", "Antihistamine", "1 tablet, once daily at night"],
  ["Levocetirizine 5mg", "Antihistamine", "1 tablet, once daily at night"],
  ["Chlorpheniramine 4mg", "Antihistamine", "1 tablet, 3x/day"],
  ["Montelukast 10mg", "Antihistamine/Anti-asthmatic", "1 tablet, once daily at night"],
  ["Omeprazole 20mg", "Proton Pump Inhibitor", "1 capsule, once daily before food"],
  ["Pantoprazole 40mg", "Proton Pump Inhibitor", "1 tablet, once daily before food"],
  ["Ranitidine 150mg", "H2 Blocker", "1 tablet, 2x/day"],
  ["Domperidone 10mg", "Antiemetic", "1 tablet, 3x/day before food"],
  ["Ondansetron 4mg", "Antiemetic", "1 tablet, 2x/day"],
  ["ORS Sachet", "Rehydration", "1 sachet in 1L water, as needed"],
  ["Loperamide 2mg", "Antidiarrheal", "1 tablet after each loose stool, max 4/day"],
  ["Metformin 500mg", "Antidiabetic", "1 tablet, 2x/day with food"],
  ["Glimepiride 1mg", "Antidiabetic", "1 tablet, once daily before breakfast"],
  ["Amlodipine 5mg", "Antihypertensive", "1 tablet, once daily"],
  ["Losartan 50mg", "Antihypertensive", "1 tablet, once daily"],
  ["Atenolol 50mg", "Beta Blocker", "1 tablet, once daily"],
  ["Atorvastatin 10mg", "Statin", "1 tablet, once daily at night"],
  ["Salbutamol Inhaler", "Bronchodilator", "2 puffs as needed"],
  ["Cough Syrup (Dextromethorphan)", "Antitussive", "10ml, 3x/day"],
  ["Vitamin D3 60000 IU", "Supplement", "1 sachet, once weekly"],
  ["Vitamin B-Complex", "Supplement", "1 tablet, once daily"],
  ["Iron + Folic Acid", "Supplement", "1 tablet, once daily after food"],
  ["Calcium + Vitamin D3", "Supplement", "1 tablet, once daily"],
  ["Multivitamin Tablet", "Supplement", "1 tablet, once daily"],
  ["Diclofenac Gel", "Topical NSAID", "Apply 2-3x/day on affected area"],
  ["Povidone Iodine Ointment", "Antiseptic", "Apply on wound, 2x/day"],
  ["Hydrocortisone Cream 1%", "Topical Steroid", "Apply thin layer, 2x/day"],
  ["Amoxicillin-Clavulanate 625mg", "Antibiotic", "1 tablet, 2x/day for 5-7 days"],
  ["Diazepam 5mg", "Anxiolytic", "1 tablet at night, as directed"],
  ["Prednisolone 5mg", "Corticosteroid", "As directed by physician"],
  ["Insulin (as prescribed)", "Antidiabetic — Injectable", "As directed by physician"],
  ["Thyroxine 50mcg", "Thyroid hormone", "1 tablet, once daily on empty stomach"],

  // ── Pharmacy Owner feature ──────────────────────────────────────────────
  `CREATE TABLE IF NOT EXISTS pharmacies (
    id            TEXT PRIMARY KEY,
    owner_id      TEXT,
    hospital_id   TEXT REFERENCES hospitals(id) ON DELETE SET NULL,
    name          TEXT NOT NULL,
    description   TEXT,
    address       TEXT,
    area          TEXT,
    phone         TEXT,
    email         TEXT,
    latitude      TEXT,
    longitude     TEXT,
    opening_hours TEXT,
    logo_url      TEXT,
    is_active     INTEGER NOT NULL DEFAULT 1,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS pharmacy_owners (
    id          TEXT PRIMARY KEY,
    pharmacy_id TEXT REFERENCES pharmacies(id) ON DELETE CASCADE,
    name        TEXT NOT NULL,
    email       TEXT UNIQUE NOT NULL,
    password    TEXT NOT NULL,
    phone       TEXT,
    is_active   INTEGER NOT NULL DEFAULT 1,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS pharmacy_enquiries (
    id          TEXT PRIMARY KEY,
    pharmacy_id TEXT NOT NULL REFERENCES pharmacies(id) ON DELETE CASCADE,
    patient_id  TEXT REFERENCES users(id) ON DELETE SET NULL,
    name        TEXT NOT NULL,
    phone       TEXT NOT NULL,
    message     TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  "CREATE INDEX IF NOT EXISTS idx_pharmacies_area ON pharmacies(area)",
  "CREATE INDEX IF NOT EXISTS idx_pharmacy_enquiries_pharmacy ON pharmacy_enquiries(pharmacy_id)",
];

const MIGRATIONS = [
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT",
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_verified INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS password_set INTEGER NOT NULL DEFAULT 1",
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS privacy_consent_version TEXT",
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS privacy_consent_at TIMESTAMPTZ",
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS abha_id TEXT",
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS abha_linked_at TIMESTAMPTZ",
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS walkin_hospital_id TEXT",
  "ALTER TABLE bookings ADD COLUMN IF NOT EXISTS razorpay_order_id TEXT",
  "ALTER TABLE bookings ADD COLUMN IF NOT EXISTS razorpay_payment_id TEXT",
  "ALTER TABLE bookings ADD COLUMN IF NOT EXISTS refund_id TEXT",
  "ALTER TABLE doctors ADD COLUMN IF NOT EXISTS status_override TEXT",
  "ALTER TABLE doctors ADD COLUMN IF NOT EXISTS is_active INTEGER NOT NULL DEFAULT 1",
  "ALTER TABLE doctors ADD COLUMN IF NOT EXISTS password TEXT",
  "ALTER TABLE doctors ADD COLUMN IF NOT EXISTS avg_minutes_per_patient INTEGER DEFAULT 5",
  "ALTER TABLE doctors ADD COLUMN IF NOT EXISTS hpr_id TEXT",
  "ALTER TABLE hospitals ADD COLUMN IF NOT EXISTS is_free INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE doctors ADD COLUMN IF NOT EXISTS walk_in_interval INTEGER NOT NULL DEFAULT 5",
  "ALTER TABLE doctors ADD COLUMN IF NOT EXISTS schedule_config TEXT",
  "ALTER TABLE bookings ADD COLUMN IF NOT EXISTS patient_age INTEGER",
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS year_of_birth INTEGER",
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS area TEXT",
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS blood_group TEXT",
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS gender TEXT",
  "ALTER TABLE bookings ADD COLUMN IF NOT EXISTS patient_gender TEXT",
  "ALTER TABLE bookings ADD COLUMN IF NOT EXISTS patient_blood_group TEXT",
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS preferred_language TEXT NOT NULL DEFAULT 'en'",
  "ALTER TABLE bookings ADD COLUMN IF NOT EXISTS patient_year_of_birth INTEGER",
  "ALTER TABLE bookings ADD COLUMN IF NOT EXISTS close_reason TEXT",
  "ALTER TABLE hospitals ADD COLUMN IF NOT EXISTS photo_data TEXT",
  "ALTER TABLE hospitals ADD COLUMN IF NOT EXISTS has_pharmacy INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE hospitals ADD COLUMN IF NOT EXISTS website TEXT",
  "ALTER TABLE pharmacy_staff ADD COLUMN IF NOT EXISTS is_active INTEGER NOT NULL DEFAULT 1",
  "ALTER TABLE pharmacy_staff ADD COLUMN IF NOT EXISTS password TEXT",
  "ALTER TABLE pharmacy_staff ADD COLUMN IF NOT EXISTS first_login INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE hospitals ADD COLUMN IF NOT EXISTS login_id TEXT UNIQUE",
  "CREATE TABLE IF NOT EXISTS nurses (id TEXT PRIMARY KEY, hospital_id TEXT NOT NULL REFERENCES hospitals(id) ON DELETE CASCADE, nurse_code TEXT UNIQUE NOT NULL, name TEXT NOT NULL, phone TEXT NOT NULL, password TEXT NOT NULL, first_login INTEGER NOT NULL DEFAULT 1, is_active INTEGER NOT NULL DEFAULT 1, created_at TIMESTAMPTZ NOT NULL DEFAULT now())",
  "CREATE INDEX IF NOT EXISTS idx_nurses_hospital ON nurses(hospital_id)",
  "ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS patient_confirmed INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMPTZ",
  "ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS diagnosis TEXT",
  "ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS diagnosis_code TEXT",
  "ALTER TABLE bookings ADD COLUMN IF NOT EXISTS follow_up_days INTEGER",
  "ALTER TABLE bookings ADD COLUMN IF NOT EXISTS follow_up_date TEXT",
  "ALTER TABLE hospitals ADD COLUMN IF NOT EXISTS admin_user_id TEXT REFERENCES users(id) ON DELETE SET NULL",
  "ALTER TABLE hospitals ADD COLUMN IF NOT EXISTS plan TEXT NOT NULL DEFAULT 'premium' CHECK (plan IN ('basic','premium'))",
  "ALTER TABLE hospitals ADD COLUMN IF NOT EXISTS rate_per_token REAL NOT NULL DEFAULT 15",
  "ALTER TABLE bookings ADD COLUMN IF NOT EXISTS rate_per_token REAL",
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS first_login INTEGER NOT NULL DEFAULT 0",
  "CREATE TABLE IF NOT EXISTS inward_patients (id TEXT PRIMARY KEY, hospital_id TEXT NOT NULL REFERENCES hospitals(id) ON DELETE CASCADE, patient_name TEXT NOT NULL, phone TEXT, age INTEGER, gender TEXT, ward TEXT, bed_number TEXT, admitting_doctor_id TEXT REFERENCES doctors(id) ON DELETE SET NULL, admitting_doctor_name TEXT, diagnosis TEXT, notes TEXT, status TEXT NOT NULL DEFAULT 'admitted' CHECK(status IN ('admitted','discharged')), admitted_at TIMESTAMPTZ NOT NULL DEFAULT now(), discharged_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now())",
  "CREATE INDEX IF NOT EXISTS idx_inward_hospital ON inward_patients(hospital_id)",
  "CREATE INDEX IF NOT EXISTS idx_inward_status ON inward_patients(status)",
  "ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS patient_type TEXT NOT NULL DEFAULT 'OP' CHECK(patient_type IN ('OP','IP'))",
  "ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS inward_id TEXT REFERENCES inward_patients(id) ON DELETE SET NULL",
  "ALTER TABLE prescriptions ALTER COLUMN booking_id DROP NOT NULL",
  "ALTER TABLE prescriptions ALTER COLUMN patient_id DROP NOT NULL",
  "ALTER TABLE prescriptions ALTER COLUMN doctor_id DROP NOT NULL",
  "CREATE INDEX IF NOT EXISTS idx_prescriptions_inward ON prescriptions(inward_id)",
  "CREATE INDEX IF NOT EXISTS idx_prescriptions_type ON prescriptions(patient_type)",
  `CREATE TABLE IF NOT EXISTS ambulance_bookings (
    id             TEXT PRIMARY KEY,
    patient_id     TEXT REFERENCES users(id) ON DELETE SET NULL,
    patient_name   TEXT NOT NULL,
    phone          TEXT NOT NULL,
    pickup_address TEXT NOT NULL,
    landmark       TEXT,
    latitude       REAL,
    longitude      REAL,
    emergency_type TEXT NOT NULL DEFAULT 'general',
    status         TEXT NOT NULL DEFAULT 'requested' CHECK(status IN ('requested','dispatched','en_route','arrived','completed','cancelled')),
    hospital_id    TEXT REFERENCES hospitals(id) ON DELETE SET NULL,
    notes          TEXT,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  "CREATE INDEX IF NOT EXISTS idx_ambulance_status ON ambulance_bookings(status)",
  "CREATE INDEX IF NOT EXISTS idx_ambulance_patient ON ambulance_bookings(patient_id)",
  "CREATE INDEX IF NOT EXISTS idx_ambulance_hospital ON ambulance_bookings(hospital_id)",
  "ALTER TABLE bookings ADD COLUMN IF NOT EXISTS archived BOOLEAN NOT NULL DEFAULT FALSE",
  "ALTER TABLE bookings ADD COLUMN IF NOT EXISTS archived_doctor BOOLEAN NOT NULL DEFAULT FALSE",
  "ALTER TABLE bookings ADD COLUMN IF NOT EXISTS archived_hospital BOOLEAN NOT NULL DEFAULT FALSE",
  "CREATE INDEX IF NOT EXISTS idx_bookings_arch_doc ON bookings(doctor_id, archived_doctor)",
  "ALTER TABLE bookings ADD COLUMN IF NOT EXISTS late_flag INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE bookings ADD COLUMN IF NOT EXISTS late_eta_minutes INTEGER",
  "ALTER TABLE bookings ADD COLUMN IF NOT EXISTS late_marked_at TIMESTAMPTZ",
  "ALTER TABLE bookings ADD COLUMN IF NOT EXISTS consult_started_at TIMESTAMPTZ",
  "ALTER TABLE bookings ADD COLUMN IF NOT EXISTS consult_ended_at TIMESTAMPTZ",
  "ALTER TABLE bookings ADD COLUMN IF NOT EXISTS wait_alert_sent_at TIMESTAMPTZ",
  "CREATE INDEX IF NOT EXISTS idx_bookings_consult_hist ON bookings(doctor_id, consult_ended_at) WHERE consult_ended_at IS NOT NULL",
  `CREATE TABLE IF NOT EXISTS doctor_availability (
    doctor_id           TEXT PRIMARY KEY REFERENCES doctors(id) ON DELETE CASCADE,
    status              TEXT NOT NULL DEFAULT 'available' CHECK (status IN ('available','on_break')),
    break_id            TEXT,
    reason              TEXT,
    custom_reason       TEXT,
    started_at          TIMESTAMPTZ,
    expected_return_at  TIMESTAMPTZ,
    overdue_notified_at TIMESTAMPTZ,
    version             INTEGER NOT NULL DEFAULT 0,
    updated_by          TEXT,
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS doctor_availability_log (
    id                 TEXT PRIMARY KEY,
    doctor_id          TEXT NOT NULL REFERENCES doctors(id) ON DELETE CASCADE,
    hospital_id        TEXT,
    break_id           TEXT NOT NULL,
    action             TEXT NOT NULL CHECK (action IN ('start','extend','resume','overdue')),
    reason             TEXT,
    custom_reason      TEXT,
    minutes            INTEGER,
    started_at         TIMESTAMPTZ,
    expected_return_at TIMESTAMPTZ,
    actual_return_at   TIMESTAMPTZ,
    duration_seconds   INTEGER,
    actor_id           TEXT,
    actor_role         TEXT,
    idempotency_key    TEXT UNIQUE,
    at                 TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
  )`,
  "CREATE INDEX IF NOT EXISTS idx_daal_doctor ON doctor_availability_log(doctor_id, at DESC)",
  "CREATE INDEX IF NOT EXISTS idx_bookings_archived ON bookings(archived)",
  `CREATE TABLE IF NOT EXISTS labs (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    area        TEXT NOT NULL,
    address     TEXT,
    phone       TEXT,
    rating      REAL NOT NULL DEFAULT 4.5,
    photo_url   TEXT,
    is_active   BOOLEAN NOT NULL DEFAULT TRUE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS lab_tests (
    id            TEXT PRIMARY KEY,
    name          TEXT NOT NULL,
    category      TEXT NOT NULL DEFAULT 'general',
    sample_type   TEXT NOT NULL DEFAULT 'blood',
    report_hours  INTEGER NOT NULL DEFAULT 24,
    description   TEXT,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS lab_test_offerings (
    id          TEXT PRIMARY KEY,
    lab_id      TEXT NOT NULL REFERENCES labs(id) ON DELETE CASCADE,
    test_id     TEXT NOT NULL REFERENCES lab_tests(id) ON DELETE CASCADE,
    price       REAL NOT NULL,
    is_active   BOOLEAN NOT NULL DEFAULT TRUE,
    UNIQUE(lab_id, test_id)
  )`,
  `CREATE TABLE IF NOT EXISTS lab_bookings (
    id                TEXT PRIMARY KEY,
    patient_id        TEXT REFERENCES users(id) ON DELETE SET NULL,
    patient_name      TEXT NOT NULL,
    phone             TEXT NOT NULL,
    lab_id            TEXT NOT NULL REFERENCES labs(id) ON DELETE CASCADE,
    test_id           TEXT NOT NULL REFERENCES lab_tests(id) ON DELETE CASCADE,
    slot_date         TEXT NOT NULL,
    slot_time         TEXT NOT NULL,
    collection_type   TEXT NOT NULL DEFAULT 'home' CHECK(collection_type IN ('home','walk_in')),
    address           TEXT,
    price             REAL NOT NULL,
    payment_done      BOOLEAN NOT NULL DEFAULT FALSE,
    status            TEXT NOT NULL DEFAULT 'booked' CHECK(status IN ('booked','technician_assigned','sample_collected','processing','report_ready','cancelled')),
    report_url        TEXT,
    notes             TEXT,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  "CREATE INDEX IF NOT EXISTS idx_lab_bookings_patient ON lab_bookings(patient_id)",
  "CREATE INDEX IF NOT EXISTS idx_lab_bookings_lab ON lab_bookings(lab_id)",
  "CREATE INDEX IF NOT EXISTS idx_lab_bookings_status ON lab_bookings(status)",
  "CREATE INDEX IF NOT EXISTS idx_lab_test_offerings_lab ON lab_test_offerings(lab_id)",
  "ALTER TABLE lab_bookings ADD COLUMN IF NOT EXISTS token_number INTEGER",
  "ALTER TABLE lab_bookings ADD COLUMN IF NOT EXISTS patient_gender TEXT",
  "ALTER TABLE lab_bookings ADD COLUMN IF NOT EXISTS late_flag BOOLEAN NOT NULL DEFAULT FALSE",
  "ALTER TABLE lab_bookings ADD COLUMN IF NOT EXISTS late_eta_minutes INTEGER",
  "ALTER TABLE lab_bookings ADD COLUMN IF NOT EXISTS late_marked_at TIMESTAMPTZ",
  `CREATE TABLE IF NOT EXISTS lab_test_sessions (
    session_id      TEXT PRIMARY KEY,
    lab_id          TEXT NOT NULL REFERENCES labs(id) ON DELETE CASCADE,
    test_id         TEXT NOT NULL REFERENCES lab_tests(id) ON DELETE CASCADE,
    date            TEXT NOT NULL,
    token_statuses  TEXT NOT NULL DEFAULT '{}',
    current_token   INTEGER,
    next_token      INTEGER,
    is_closed       INTEGER NOT NULL DEFAULT 0,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  "CREATE INDEX IF NOT EXISTS idx_lab_test_sessions_lab ON lab_test_sessions(lab_id)",
  "UPDATE lab_bookings lb SET token_number = sub.rn FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY lab_id, test_id, slot_date ORDER BY created_at, id) AS rn FROM lab_bookings WHERE token_number IS NULL) sub WHERE lb.id = sub.id AND lb.token_number IS NULL",
  "UPDATE lab_bookings SET slot_time='morning' WHERE slot_time NOT IN ('morning','afternoon')",
  "UPDATE lab_test_sessions SET session_id = session_id || '_morning' WHERE session_id !~ '_(morning|afternoon)$'",
  "DROP INDEX IF EXISTS uq_lab_bookings_token",
  "CREATE UNIQUE INDEX IF NOT EXISTS uq_lab_bookings_token_session ON lab_bookings(lab_id, test_id, slot_date, slot_time, token_number) WHERE token_number IS NOT NULL",
  "ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check",
  "ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role = ANY (ARRAY['patient'::text, 'doctor'::text, 'admin'::text, 'hospital_admin'::text, 'lab_admin'::text]))",
  "ALTER TABLE labs ADD COLUMN IF NOT EXISTS login_id TEXT UNIQUE",
  "ALTER TABLE labs ADD COLUMN IF NOT EXISTS admin_user_id TEXT REFERENCES users(id) ON DELETE SET NULL",
  "ALTER TABLE labs ADD COLUMN IF NOT EXISTS home_collection BOOLEAN NOT NULL DEFAULT FALSE",
  "ALTER TABLE labs ADD COLUMN IF NOT EXISTS home_collection_fee REAL NOT NULL DEFAULT 0",
  "ALTER TABLE labs ADD COLUMN IF NOT EXISTS map_location TEXT",
  "ALTER TABLE doctors ADD COLUMN IF NOT EXISTS doctor_fee REAL",
];


let ready = false;
async function init() {
  if (ready) return;
  const client = await pool.connect();
  try {
    await client.query(SCHEMA_SQL);
    for (const sql of MIGRATIONS) {
      try {
        await client.query(sql);
      } catch (err) {
        console.warn("[DB] migration skipped:", err.message);
      }
    }

    for (const [name, category, commonDosage] of MEDICINE_SEED) {
      const id = `med_${name.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`;
      await client.query(
        `INSERT INTO medicines (id, name, category, common_dosage)
         VALUES ($1,$2,$3,$4)
         ON CONFLICT (name) DO NOTHING`,
        [id, name, category, commonDosage]
      );
    }

    ready = true;
    console.log("✅  Database ready (Supabase Postgres)");
  } finally {
    client.release();
  }
}

const otpCleanupInterval = setInterval(async () => {
  try {
    const result = await pool.query("DELETE FROM otp_pending WHERE expires_at < $1", [Date.now()]);
    if (result.rowCount > 0) console.log(`[DB] Cleaned ${result.rowCount} expired OTPs`);
  } catch (err) {
    console.error("[DB] OTP cleanup error:", err.message);
  }
}, 10 * 60 * 1000);
otpCleanupInterval.unref();

module.exports = { pool, init };
