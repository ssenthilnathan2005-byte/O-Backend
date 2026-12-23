// One push per booking when the estimated wait drops to 10 minutes or less.
const { pool } = require("../db/init");
const { sendPushToBooking } = require("./push");
const { averageMinutes } = require("../routes/wait_time");

const ALERT_MINUTES = 10;
const EVERY_MS = 30_000;
const todayIST = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);

async function checkSession(s) {
  const { avg } = await averageMinutes(s.doctor_id, s.session_id, s.avg_minutes_per_patient);
  const { rows } = await pool.query(
    `SELECT id, patient_id, for_user_id, doctor_name, token_number, wait_alert_sent_at,
            EXTRACT(EPOCH FROM (now() - consult_started_at)) AS secs
     FROM bookings WHERE session_id=$1 AND status='confirmed'`,
    [s.session_id]
  );
  const inside = rows.find((b) => b.token_number === s.current_token);
  const remaining = inside && inside.secs !== null ? Math.max(avg - Number(inside.secs) / 60, 1) : 0;
  const waiting = rows.filter((b) => b.token_number !== s.current_token);

  for (const b of waiting) {
    if (b.wait_alert_sent_at) continue;
    const ahead = b.token_number === s.next_token
      ? 0
      : waiting.filter((w) => w.token_number === s.next_token || w.token_number < b.token_number).length;
    const wait = Math.max(Math.round(remaining + ahead * avg), 1);
    if (wait > ALERT_MINUTES) continue;

    // claim first, so a patient can never get it twice
    const claim = await pool.query(
      "UPDATE bookings SET wait_alert_sent_at=now() WHERE id=$1 AND wait_alert_sent_at IS NULL",
      [b.id]
    );
    if (!claim.rowCount) continue;
    console.log("[wait alert] sending: token", b.token_number, "wait", wait, "session", s.session_id);
    await sendPushToBooking(b, {
      title: "Your turn is close",
      body: "About " + wait + " min left. Token #" + b.token_number + " - Dr. " + b.doctor_name + ". Please be at the clinic.",
      data: { tag: "wait-alert", link: "/patient/track/" + encodeURIComponent(s.session_id) + "/" + b.token_number },
    }).catch(() => {});
  }
}

let running = false;
async function run() {
  if (running) return;
  running = true;
  try {
    // only queues that have started today, not closed, doctor not on a break
    const { rows } = await pool.query(
      `SELECT ts.session_id, ts.doctor_id, ts.current_token, ts.next_token, d.avg_minutes_per_patient
       FROM token_states ts
       JOIN doctors d ON d.id = ts.doctor_id
       LEFT JOIN doctor_availability da ON da.doctor_id = ts.doctor_id
       WHERE ts.date=$1 AND ts.is_closed=0 AND ts.current_token IS NOT NULL
         AND COALESCE(da.status,'available') <> 'on_break'`,
      [todayIST()]
    );
    for (const s of rows) {
      await checkSession(s).catch((e) => console.error("[wait alert]", s.session_id, e.message));
    }
  } catch (e) {
    console.error("[wait alert]", e.message);
  } finally {
    running = false;
  }
}

function start() {
  setInterval(run, EVERY_MS).unref();
}

module.exports = { start, run };
