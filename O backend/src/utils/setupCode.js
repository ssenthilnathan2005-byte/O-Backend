"use strict";
// One-time setup codes for first-login passwords. Only the hash is stored.
const crypto = require("crypto");
const { pool } = require("../db/init");

const hash = (c) => crypto.createHash("sha256").update(String(c || "").trim().toUpperCase()).digest("hex");
let ready;
function ensure() {
  if (!ready) ready = pool.query("CREATE TABLE IF NOT EXISTS setup_codes (user_id TEXT PRIMARY KEY, code_hash TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL)")
    .then(() => pool.query("ALTER TABLE setup_codes ENABLE ROW LEVEL SECURITY"))
    .catch((e) => { ready = null; throw e; });
  return ready;
}
async function issue(userId) {
  await ensure();
  const abc = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const code = Array.from({ length: 8 }, () => abc[crypto.randomInt(abc.length)]).join("");
  await pool.query("INSERT INTO setup_codes (user_id, code_hash, expires_at) VALUES ($1,$2, now() + interval '3 days') ON CONFLICT (user_id) DO UPDATE SET code_hash=EXCLUDED.code_hash, expires_at=EXCLUDED.expires_at", [userId, hash(code)]);
  return code;
}
// Deleting in one statement means a code can be used only once.
async function consume(userId, code) {
  await ensure();
  const r = await pool.query("DELETE FROM setup_codes WHERE user_id=$1 AND code_hash=$2 AND expires_at > now()", [userId, hash(code)]);
  return r.rowCount === 1;
}
module.exports = { issue, consume };
