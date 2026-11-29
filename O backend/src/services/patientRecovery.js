"use strict";
// One-time account-recovery codes issued by the admin console for patients who cannot reset by email.
const crypto = require("crypto");
const { pool } = require("../db/init");
const SECRET = require("../utils/secrets").JWT_SECRET;

const TTL_MINUTES = 15;
const MAX_ATTEMPTS = 5;

let ready = null;
function ensureTable() {
  if (!ready) {
    ready = pool.query(`
      CREATE TABLE IF NOT EXISTS patient_recovery_codes (
        id          TEXT PRIMARY KEY,
        user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        code_hash   TEXT NOT NULL,
        attempts    INTEGER NOT NULL DEFAULT 0,
        expires_at  TIMESTAMPTZ NOT NULL,
        used_at     TIMESTAMPTZ,
        created_by  TEXT,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
      )`).catch((e) => { ready = null; throw e; });
  }
  return ready;
}

function newCode() { return String(crypto.randomInt(0, 1000000)).padStart(6, "0"); }

function hashCode(userId, code) {
  return crypto.createHmac("sha256", SECRET).update(String(userId) + ":" + String(code)).digest("hex");
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

module.exports = { ensureTable, newCode, hashCode, safeEqual, TTL_MINUTES, MAX_ATTEMPTS };
