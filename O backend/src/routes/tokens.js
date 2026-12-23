"use strict";
const { refundBooking } = require("./payments");
const { sendTokenCalled } = require("../services/whatsapp");
const { sendPushToPatient, sendPushToBooking } = require("../services/push");
const express = require("express");
const { pool } = require("../db/init");
const { requireDoctorOrAdmin, requireAuth } = require("../middleware/auth");
const { broadcast } = require("../services/ws");
const { getSessionCapacity, getSessionTiming } = require("../utils/scheduleCapacity");

const router = express.Router();

// Push "you're next" to the patient now first in line (after a consult is done or a patient is skipped).
async function notifyNextUp(client, sessionId, tokenNum) {
  if (tokenNum === null || tokenNum === undefined) return;
  try {
    const { rows } = await client.query(
      "SELECT * FROM bookings WHERE session_id=$1 AND token_number=$2 AND status='confirmed' LIMIT 1",
      [sessionId, tokenNum]
    );
    const b = rows[0];
    if (!b) return;
    sendPushToBooking(b, {
      title: "You're next!",
      body: "Token #" + tokenNum + " - Dr. " + b.doctor_name + " has finished with the previous patient. Please be ready to go in.",
      data: { tag: "token-yellow", link: "/patient/track/" + encodeURIComponent(sessionId) + "/" + tokenNum },
    }).catch(() => {});
  } catch (_) {}
}
const SENTINEL = "__cancelled__";

// Consultation timing (used for real average-consultation-time estimates).
// Runs inside a SAVEPOINT so a failure here can never break regulate/complete/skip.
async function recordConsult(client, sql, params) {
  try {
    await client.query("SAVEPOINT consult_ts");
    await client.query(sql, params);
    await client.query("RELEASE SAVEPOINT consult_ts");
  } catch (e) {
    try { await client.query("ROLLBACK TO SAVEPOINT consult_ts"); } catch (_) {}
    console.error("[tokens] consult timestamp skipped:", e.message);
  }
}
const SQL_CONSULT_START =
  "UPDATE bookings SET consult_started_at = COALESCE(consult_started_at, now()) WHERE session_id=$1 AND token_number=$2 AND status<>'cancelled'";
const SQL_CONSULT_END =
  "UPDATE bookings SET consult_ended_at = COALESCE(consult_ended_at, now()) WHERE session_id=$1 AND token_number=$2 AND consult_started_at IS NOT NULL";
const SQL_CONSULT_CLEAR =
  "UPDATE bookings SET consult_started_at = NULL, consult_ended_at = NULL WHERE session_id=$1 AND token_number=$2";

// ── Helpers ───────────────────────────────────────────────────────────────────
async function getState(sessionId, queryable = pool) {
  const { rows } = await queryable.query("SELECT * FROM token_states WHERE session_id=$1", [sessionId]);
  return rows[0] || null;
}

function parseState(row) {
  if (!row) return null;
  return {
    sessionId:        row.session_id,
    doctorId:         row.doctor_id,
    date:             row.date,
    session:          row.session,
    tokenStatuses:    JSON.parse(row.token_statuses  || "{}"),
    prioritySlots:    JSON.parse(row.priority_slots  || "{}"),
    currentToken:     row.current_token,
    nextToken:        row.next_token,
    isClosed:         row.is_closed === 1,
    cancelledSessions: JSON.parse(row.cancelled_keys || "[]"),
  };
}

// Single reusable update query — same shape as the old precompiled statement,
// just run through pool/client.query now instead of a prepared statement object.
async function saveState(queryable, sid, statuses, slots, current, next, closed) {
  await queryable.query(
    `UPDATE token_states SET token_statuses=$1, priority_slots=$2,
     current_token=$3, next_token=$4, is_closed=$5, updated_at=now()
     WHERE session_id=$6`,
    [
      JSON.stringify(statuses),
      JSON.stringify(slots),
      current ?? null,
      next    ?? null,
      closed ? 1 : 0,
      sid,
    ]
  );
}

async function broadcastState(sessionId) {
  const state = parseState(await getState(sessionId));
  if (state) broadcast(sessionId, { type: "state_update", state });
}

// Wrap every write in a transaction + error handler.
// fn receives (state, client) — use `client` for any queries inside the
// transaction so they run on the same connection as BEGIN/COMMIT.
async function withTx(sessionId, res, fn) {
  const client = await pool.connect();
  try {
    const row = await getState(sessionId, client);
    if (!row) { return res.status(404).json({ error: "Session not found" }); }

    try {
      await client.query("BEGIN");
      await fn(parseState(row), client);
      await client.query("COMMIT");
    } catch (txErr) {
      await client.query("ROLLBACK");
      throw txErr;
    }

    await broadcastState(sessionId);
    const finalRow = await getState(sessionId);
    res.json(parseState(finalRow));
  } catch (err) {
    console.error(`[tokens] error session=${sessionId}:`, err.message);
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
}

// ── GET token state ───────────────────────────────────────────────────────────
router.get("/:sessionId", async (req, res) => {
  try {
    const row = await getState(req.params.sessionId);
    res.json(row ? parseState(row) : null);
  } catch (err) {
    console.error("[tokens GET]", err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── POST regulate ─────────────────────────────────────────────────────────────
// Doctors run only their own queue; hospital admins only their own hospital's
async function requireOwnSession(req, res, next) {
  try {
    const u = req.user;
    const docId = String(req.params.sessionId || "").split("_").slice(0, -2).join("_");
    if (u.role === "doctor") {
      if (u.doctorId === docId) return next();
      return res.status(403).json({ error: "Not your queue" });
    }
    if (u.hospitalId) {
      const { rows } = await pool.query("SELECT hospital_id FROM doctors WHERE id=$1", [docId]);
      if (!rows[0] || rows[0].hospital_id !== u.hospitalId) return res.status(403).json({ error: "Not your hospital's queue" });
    }
    next();
  } catch (e) { res.status(500).json({ error: "Could not check access" }); }
}

router.post("/:sessionId/regulate", requireDoctorOrAdmin, requireOwnSession, async (req, res) => {
  const clicked = Number(req.body.clickedToken);
  if (!Number.isInteger(clicked))
    return res.status(400).json({ error: "clickedToken must be an integer" });

  await withTx(req.params.sessionId, res, async (state, client) => {
    const statuses = { ...state.tokenStatuses };
    let { currentToken, nextToken } = state;

    // If moving to a new token, auto-complete the previous one in DB too
    if (currentToken !== null && currentToken !== clicked) {
      statuses[currentToken] = "green";
      await client.query(
        "UPDATE bookings SET status='completed' WHERE session_id=$1 AND token_number=$2 AND status='confirmed'",
        [req.params.sessionId, currentToken]
      );
      await recordConsult(client, SQL_CONSULT_END, [req.params.sessionId, currentToken]);
    }

    statuses[clicked] = "orange";
    await recordConsult(client, SQL_CONSULT_START, [req.params.sessionId, clicked]);
    currentToken = clicked;

    if (nextToken !== null && statuses[nextToken] === "yellow")
      statuses[nextToken] = "red";

    const reds = Object.entries(statuses)
      .filter(([n, s]) => s === "red" && Number(n) !== clicked)
      .map(([n]) => Number(n)).sort((a, b) => a - b);

    const nextRed = reds[0] ?? null;
    if (nextRed !== null) statuses[nextRed] = "yellow";
    nextToken = nextRed;

    await saveState(client, req.params.sessionId, statuses, state.prioritySlots, currentToken, nextToken, state.isClosed);

    // Send WhatsApp notification to called patient
    try {
      const { rows: bookingRows } = await client.query(
        `SELECT b.*, u.phone as uphone FROM bookings b LEFT JOIN users u ON b.patient_id=u.id
         WHERE b.session_id=$1 AND b.token_number=$2 AND b.status!='cancelled' LIMIT 1`,
        [req.params.sessionId, clicked]
      );
      const booking = bookingRows[0];
      if (booking) {
        const parts = req.params.sessionId.split("_");
        const { rows: docRows } = await client.query("SELECT * FROM doctors WHERE id=$1", [parts.slice(0, -2).join("_")]);
        const doc = docRows[0];
        const hosp = doc ? (await client.query("SELECT name FROM hospitals WHERE id=$1", [doc.hospital_id])).rows[0] : null;
        sendTokenCalled({ phone: booking.phone || booking.uphone, patientName: booking.patient_name, tokenNumber: clicked, doctorName: booking.doctor_name, hospitalName: hosp?.name || "" }).catch(() => {});
        sendPushToBooking(booking, { title: "Your turn has arrived!", body: "Token #" + clicked + " - Dr. " + booking.doctor_name + " is ready for you. Please come in now.", data: { tag: "token-orange" } }).catch(() => {});
      }
      if (nextRed !== null) {
        const { rows: nextBookingRows } = await client.query(
          "SELECT * FROM bookings WHERE session_id=$1 AND token_number=$2 AND status!='cancelled' LIMIT 1",
          [req.params.sessionId, nextRed]
        );
        const nextBooking = nextBookingRows[0];
        if (nextBooking) sendPushToBooking(nextBooking, { title: "Get Ready!", body: "Token #" + nextRed + " - You are next. Dr. " + nextBooking.doctor_name + " will call you soon.", data: { tag: "token-yellow" } }).catch(() => {});
      }
    } catch(_) {}
  });
});

// ── POST complete ─────────────────────────────────────────────────────────────
// Marks the current token as green (seen by doctor) — NOT eligible for refund
router.post("/:sessionId/complete", requireDoctorOrAdmin, requireOwnSession, async (req, res) => {
  await withTx(req.params.sessionId, res, async (state, client) => {
    const statuses = { ...state.tokenStatuses };
    const completedToken = state.currentToken;
    if (completedToken !== null) statuses[completedToken] = "green";

    let next = state.nextToken;
    if (next === null) {
      const reds = Object.entries(statuses)
        .filter(([, s]) => s === "red").map(([n]) => Number(n)).sort((a, b) => a - b);
      if (reds[0] !== undefined) { statuses[reds[0]] = "yellow"; next = reds[0]; }
    }
    await saveState(client, req.params.sessionId, statuses, state.prioritySlots, null, next, state.isClosed);
    await notifyNextUp(client, req.params.sessionId, next);

    // Mark the booking as 'completed' — no refund applicable
    if (completedToken !== null) {
      await client.query(
        "UPDATE bookings SET status='completed' WHERE session_id=$1 AND token_number=$2 AND status='confirmed'",
        [req.params.sessionId, completedToken]
      );
      await recordConsult(client, SQL_CONSULT_END, [req.params.sessionId, completedToken]);
    }
  });
});

// ── POST skip ─────────────────────────────────────────────────────────────────
// Patient was not present — marked unvisited (purple). Eligible for refund.
// Accepts optional tokenNum in body — used when skipping directly from a red
// token without calling regulate first (currentToken would be null otherwise).
router.post("/:sessionId/skip", requireDoctorOrAdmin, requireOwnSession, async (req, res) => {
  await withTx(req.params.sessionId, res, async (state, client) => {
    const statuses = { ...state.tokenStatuses };

    // Use explicit tokenNum if provided (direct skip from red/yellow),
    // otherwise fall back to currentToken (skip after marking ongoing)
    const skippedToken = (req.body.tokenNum != null)
      ? Number(req.body.tokenNum)
      : state.currentToken;

    if (skippedToken !== null) {
      statuses[skippedToken] = "unvisited"; // purple
    }

    // If this token was the current active one, clear it
    const newCurrent = state.currentToken === skippedToken ? null : state.currentToken;

    // Find next red token to become yellow (next up)
    let next = (state.nextToken !== skippedToken) ? state.nextToken : null;
    if (next === null) {
      const reds = Object.entries(statuses)
        .filter(([n, s]) => s === "red" && Number(n) !== skippedToken)
        .map(([n]) => Number(n))
        .sort((a, b) => a - b);
      if (reds[0] !== undefined) { statuses[reds[0]] = "yellow"; next = reds[0]; }
    }

    await saveState(client, req.params.sessionId, statuses, state.prioritySlots, newCurrent, next, state.isClosed);
    if (newCurrent === null) await notifyNextUp(client, req.params.sessionId, next);

    // Mark the skipped patient's booking as 'unvisited' — refund eligible
    if (skippedToken !== null) {
      await client.query(
        "UPDATE bookings SET status='unvisited' WHERE session_id=$1 AND token_number=$2 AND status='confirmed'",
        [req.params.sessionId, skippedToken]
      );
      await recordConsult(client, SQL_CONSULT_CLEAR, [req.params.sessionId, skippedToken]);
    }
  });
});

// ── POST complete-skipped ─────────────────────────────────────────────────────
// Previously skipped patient returned and was seen — NOT eligible for refund
router.post("/:sessionId/complete-skipped", requireDoctorOrAdmin, requireOwnSession, async (req, res) => {
  const tokenNum = Number(req.body.tokenNum);
  await withTx(req.params.sessionId, res, async (state, client) => {
    const statuses = { ...state.tokenStatuses };
    if (statuses[tokenNum] === "unvisited") statuses[tokenNum] = "green";
    await saveState(client, req.params.sessionId, statuses, state.prioritySlots, state.currentToken, state.nextToken, state.isClosed);

    // Patient was eventually seen — mark completed, remove from refund eligibility
    await client.query(
      "UPDATE bookings SET status='completed' WHERE session_id=$1 AND token_number=$2 AND status='unvisited'",
      [req.params.sessionId, tokenNum]
    );
  });
});


// ── Carry-over helpers ───────────────────────────────────────────────────────
const DEFAULT_SESSION_TIMES = {
  morning:   { start: "09:00", end: "12:00" },
  afternoon: { start: "14:00", end: "17:00" },
  evening:   { start: "18:00", end: "21:00" },
};
const toMin = (t) => { const [h, m] = String(t).split(":").map(Number); return h * 60 + (m || 0); };
const istNow = () => {
  const d = new Date(Date.now() + 5.5 * 3600 * 1000);
  return { date: d.toISOString().slice(0, 10), min: d.getUTCHours() * 60 + d.getUTCMinutes() };
};
const capWord = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const httpErr = (status, message) => Object.assign(new Error(message), { status });

// End a session but MOVE the still-waiting patients into a later session of the same day.
async function closeWithCarryOver(req, res, sessionId, target) {
  // Doctor ids contain an underscore (d_1780...), so read date and session from the END of the id
  const idParts = sessionId.split("_");
  const session = idParts.pop();
  const date = idParts.pop();
  const doctorId = idParts.join("_");
  if (!doctorId || !date || !session) return res.status(400).json({ error: "Invalid session id" });
  if (req.user.role === "doctor" && req.user.doctorId !== doctorId)
    return res.status(403).json({ error: "Not authorised to close another doctor's session" });
  if (!Object.keys(DEFAULT_SESSION_TIMES).includes(target) || target === session)
    return res.status(400).json({ error: "Invalid session to carry patients over to" });

  const targetSid = `${doctorId}_${date}_${target}`;
  const moved = [];
  const client = await pool.connect();
  try {
    const { rows: dRows } = await client.query("SELECT * FROM doctors WHERE id=$1", [doctorId]);
    const doctor = dRows[0];
    if (!doctor) return res.status(404).json({ error: "Doctor not found" });

    const offered = String(doctor.sessions || "").split(",").map((s) => s.trim());
    if (!offered.includes(target))
      return res.status(400).json({ error: `This doctor has no ${target} session` });

    let timings = null;
    try { timings = doctor.session_timings ? JSON.parse(doctor.session_timings) : null; } catch (_) {}
    const srcT = getSessionTiming(doctor, date, session, timings, DEFAULT_SESSION_TIMES[session]);
    const tgtT = getSessionTiming(doctor, date, target, timings, DEFAULT_SESSION_TIMES[target]);
    if (!srcT || !tgtT) return res.status(400).json({ error: "Session timings not found" });
    if (toMin(tgtT.start) <= toMin(srcT.start))
      return res.status(400).json({ error: "Patients can only be carried over to a later session" });
    const now = istNow();
    if (date === now.date && now.min >= toMin(tgtT.end))
      return res.status(400).json({ error: `${capWord(target)} session has already ended` });

    const cancelledRow = await getState(SENTINEL, client);
    const cancelledKeys = cancelledRow ? JSON.parse(cancelledRow.cancelled_keys || "[]") : [];
    if (cancelledKeys.includes(targetSid))
      return res.status(400).json({ error: `${capWord(target)} session is cancelled` });

    try {
      await client.query("BEGIN");
      // Same lock the booking flow takes, so nobody can grab a token in the target meanwhile.
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [targetSid]);

      const srcRes = await client.query("SELECT * FROM token_states WHERE session_id=$1 FOR UPDATE", [sessionId]);
      if (!srcRes.rows[0]) throw httpErr(404, "Session not found");
      const src = parseState(srcRes.rows[0]);
      if (src.isClosed) throw httpErr(409, "This session is already closed");

      const tgtRes = await client.query("SELECT * FROM token_states WHERE session_id=$1 FOR UPDATE", [targetSid]);
      const tgtRow = tgtRes.rows[0] || null;
      if (tgtRow && tgtRow.is_closed === 1) throw httpErr(409, `${capWord(target)} session is already closed`);
      const tgtStatuses = tgtRow ? JSON.parse(tgtRow.token_statuses || "{}") : {};

      const { rows: waiting } = await client.query(
        "SELECT * FROM bookings WHERE session_id=$1 AND status='confirmed' AND token_number<1000 ORDER BY token_number ASC",
        [sessionId]
      );
      const current = src.currentToken;
      const toMove = waiting.filter((b) => b.token_number !== current);

      const { rows: mx } = await client.query(
        "SELECT COALESCE(MAX(token_number),0) AS m FROM bookings WHERE session_id=$1 AND token_number<1000",
        [targetSid]
      );
      const maxTok = Math.max(
        Number(mx[0].m) || 0,
        ...Object.keys(tgtStatuses).map(Number).filter((n) => Number.isFinite(n) && n < 1000)
      );
      const free = getSessionCapacity(doctor, date, target) - maxTok;
      if (toMove.length > free)
        throw httpErr(
          409,
          `${capWord(target)} session has only ${Math.max(free, 0)} free token(s) but ${toMove.length} patient(s) are waiting. ` +
          `Choose "End and mark unvisited" instead, or ask the front desk to make room.`
        );

      const srcStatuses = { ...src.tokenStatuses };
      for (let i = 0; i < toMove.length; i++) {
        const b = toMove[i];
        const newTok = maxTok + 1 + i;
        await client.query(
          "UPDATE bookings SET session=$1, session_id=$2, token_number=$3 WHERE id=$4",
          [target, targetSid, newTok, b.id]
        );
        delete srcStatuses[b.token_number];
        tgtStatuses[newTok] = "red";
        moved.push({ booking: b, newTok });
      }

      // The patient who is in the room right now counts as seen.
      if (current !== null) {
        srcStatuses[current] = "green";
        await client.query(
          "UPDATE bookings SET status='completed' WHERE session_id=$1 AND token_number=$2 AND status='confirmed'",
          [sessionId, current]
        );
      }
      for (const [n, s] of Object.entries(srcStatuses))
        if (s === "red" || s === "yellow") srcStatuses[n] = "unvisited";

      await saveState(client, sessionId, srcStatuses, src.prioritySlots, null, null, true);
      if (tgtRow) {
        await client.query(
          "UPDATE token_states SET token_statuses=$1, updated_at=now() WHERE session_id=$2",
          [JSON.stringify(tgtStatuses), targetSid]
        );
      } else {
        await client.query(
          "INSERT INTO token_states (session_id, doctor_id, date, session, token_statuses) VALUES ($1,$2,$3,$4,$5)",
          [targetSid, doctorId, date, target, JSON.stringify(tgtStatuses)]
        );
      }
      await client.query("COMMIT");
    } catch (txErr) {
      await client.query("ROLLBACK");
      throw txErr;
    }

    await broadcastState(sessionId);
    await broadcastState(targetSid);

    for (const { booking, newTok } of moved) {
      sendPushToBooking(booking, {
        title: `Your appointment moved to ${capWord(target)} session`,
        body: `Dr. ${booking.doctor_name}'s ${capWord(session)} session has ended. You are now token #${newTok} in the ${capWord(target)} session. No need to rebook - your payment stays valid.`,
        data: { tag: "session-carried-over", bookingId: booking.id },
      }).catch(() => {});
    }
    console.log(`[tokens] carry-over ${sessionId} -> ${targetSid}: moved ${moved.length}`);
    res.json(parseState(await getState(sessionId)));
  } catch (err) {
    console.error(`[tokens] carry-over error session=${sessionId}:`, err.message);
    res.status(err.status || 500).json({ error: err.message });
  } finally {
    client.release();
  }
}

// ── POST close session ────────────────────────────────────────────────────────
router.post("/:sessionId/close", requireDoctorOrAdmin, requireOwnSession, async (req, res) => {
  const sessionId = req.params.sessionId;
  const reason = String(req.body.reason || "").trim();
  const carryOverTo = String(req.body.carryOverTo || "").trim().toLowerCase();
  if (carryOverTo) return closeWithCarryOver(req, res, sessionId, carryOverTo);

  // Find patients still waiting BEFORE we touch anything, so we know whether
  // a reason is actually required and who needs to be notified.
  const { rows: affected } = await pool.query(
    "SELECT * FROM bookings WHERE session_id=$1 AND status='confirmed'",
    [sessionId]
  );

  if (affected.length > 0 && !reason) {
    return res.status(400).json({
      error: "Please provide a reason for ending the session early — it will be shown to the patients who didn't get seen.",
    });
  }

  await withTx(sessionId, res, async (state, client) => {
    const statuses = { ...state.tokenStatuses };
    for (const [n, s] of Object.entries(statuses))
      if (s === "red" || s === "yellow") statuses[Number(n)] = "unvisited";

    await saveState(client, sessionId, statuses, state.prioritySlots, null, null, true);

    await client.query(
      "UPDATE bookings SET status='unvisited', close_reason=$1 WHERE session_id=$2 AND status='confirmed'",
      [reason || null, sessionId]
    );
  });

  // Notify every affected patient. Paid bookings are still handled in the background;
  // the message itself does not mention refunds.
  for (const b of affected) {
    if (b.payment_done === 1) refundBooking(b.id).catch(() => {});
    sendPushToPatient(b.patient_id, {
      title: "Session ended early",
      body: `Dr. ${b.doctor_name} had to end today's session early${reason ? ` (${reason})` : ""}. We're sorry for the inconvenience - please rebook for another available slot.`,
      data: { tag: "session-closed-early", bookingId: b.id },
    }).catch(() => {});
  }
});

// ── POST priority-slot ────────────────────────────────────────────────────────
router.post("/:sessionId/priority-slot", requireDoctorOrAdmin, requireOwnSession, async (req, res) => {
  const { slotIndex, slot } = req.body;
  await withTx(req.params.sessionId, res, async (state, client) => {
    const slots = { ...state.prioritySlots, [slotIndex]: slot };
    await saveState(client, req.params.sessionId, state.tokenStatuses, slots, state.currentToken, state.nextToken, state.isClosed);
  });
});

// ── POST cancel-session ───────────────────────────────────────────────────────
router.post("/cancel-session", requireDoctorOrAdmin, async (req, res) => {
  const client = await pool.connect();
  try {
    const { doctorId, date, session } = req.body;
    if (req.user.role === "doctor" && req.user.doctorId !== doctorId) {
      return res.status(403).json({ error: "Not authorised to cancel another doctor's session" });
    }
    const key = `${doctorId}_${date}_${session}`;

    try {
      await client.query("BEGIN");
      const row = await getState(SENTINEL, client);
      if (!row) {
        await client.query(
          `INSERT INTO token_states (session_id, doctor_id, date, session, cancelled_keys)
           VALUES ($1,$2,$3,$4,$5)
           ON CONFLICT (session_id) DO NOTHING`,
          [SENTINEL, "", "", "morning", JSON.stringify([key])]
        );
      } else {
        const keys = JSON.parse(row.cancelled_keys || "[]");
        if (!keys.includes(key)) {
          keys.push(key);
          await client.query(
            "UPDATE token_states SET cancelled_keys=$1 WHERE session_id=$2",
            [JSON.stringify(keys), SENTINEL]
          );
        }
      }
      await client.query("COMMIT");
    } catch (txErr) {
      await client.query("ROLLBACK");
      throw txErr;
    }

    const { rows: cancelBookings } = await pool.query(
      "SELECT id FROM bookings WHERE session_id=$1 AND status='confirmed' AND payment_done=1",
      [key]
    );
    await pool.query(
      "UPDATE bookings SET status='cancelled' WHERE session_id=$1 AND status='confirmed'",
      [key]
    );
    for (const b of cancelBookings) refundBooking(b.id).catch(() => {});
    cancelledCache.data = null;
    res.json({ success: true, cancelledKey: key });
  } catch (err) {
    console.error("[tokens cancel-session]", err.message);
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// ── GET cancelled list ────────────────────────────────────────────────────────
const cancelledCache = { data: null, ts: 0, TTL: 5 * 60 * 1000 };
router.get("/cancelled/list", requireAuth, async (req, res) => {
  try {
    if (cancelledCache.data && (Date.now() - cancelledCache.ts) < cancelledCache.TTL) {
      return res.json(cancelledCache.data);
    }
    const row = await getState(SENTINEL);
    const result = row ? JSON.parse(row.cancelled_keys || "[]") : [];
    cancelledCache.data = result;
    cancelledCache.ts = Date.now();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.bustCancelledCache = () => { cancelledCache.data = null; };
module.exports = router;
