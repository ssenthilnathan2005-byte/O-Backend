"use strict";
const { assertSessionNotOnLeave } = require("../services/sessionLeave");
const express = require("express");
const { logAccess } = require("../services/audit");
const { pool } = require("../db/init");
const { requireAuth, requireAdmin, requireDoctorOrAdmin } = require("../middleware/auth");
const { broadcast } = require("../services/ws");
const { markStaleConfirmedAsUnvisited, refundExpiredBookings } = require("../services/scheduler");
const { validateRequiredIndianPhone } = require("../utils/phone");
const { getSessionCapacity } = require("../utils/scheduleCapacity");

const router = express.Router();

// ---- Year of birth (added) ----
// Reads patientYearOfBirth from the request; returns a valid year or null.
function birthYearFrom(body) {
  const v = body && body.patientYearOfBirth;
  if (v === undefined || v === null || v === "") return null;
  const y = Number(v);
  const now = new Date().getFullYear();
  return Number.isInteger(y) && y >= now - 120 && y <= now ? y : null;
}

// Keeps patient_age equal to (this year - year of birth), so ages roll over each 1 Jan.
async function refreshBookingAges() {
  try {
    const year = new Date().getFullYear();
    const r = await pool.query(
      "UPDATE bookings SET patient_age = $1::int - patient_year_of_birth WHERE patient_year_of_birth IS NOT NULL AND patient_age IS DISTINCT FROM ($1::int - patient_year_of_birth)",
      [year]
    );
    console.log("[bookings age refresh] ok, rows updated: " + r.rowCount);
  } catch (err) {
    console.error("[bookings age refresh] FAILED: " + err.message);
  }
}
setTimeout(refreshBookingAges, 10 * 1000);
setInterval(refreshBookingAges, 6 * 60 * 60 * 1000);


function row2booking(r) {
  if (!r) return null;
  return {
    id: r.id, patientId: r.patient_id, patientName: r.patient_name,
    doctorId: r.doctor_id, doctorName: r.doctor_name, hospitalName: r.hospital_name,
    date: r.date, session: r.session, tokenNumber: r.token_number,
    sessionId: r.session_id, paymentDone: r.payment_done === 1, status: r.status,
    phone: r.phone || "", complaint: r.complaint || "", patientAge: r.patient_age ?? null, patientArea: r.patient_area ?? null,
    patientGender: r.patient_gender ?? null, patientBloodGroup: r.patient_blood_group ?? null,
    closeReason: r.close_reason || null,
    uhid: r.uhid || null,
    lateFlag: r.late_flag === 1,
    lateEtaMinutes: r.late_eta_minutes ?? null,
    createdAt: r.created_at,
    forUserId: r.for_user_id || null,
  };
}

// ── GET bookings ──────────────────────────────────────────────────────────────
router.get("/", requireAuth, async (req, res) => {
  try {
    // Lazily self-heal stale "confirmed" bookings from past dates into
    // "unvisited" — cheap DB update, safe to run on every request. Refunds
    // (network calls) are processed afterwards in the background so they
    // never delay this response.
    const justExpired = await markStaleConfirmedAsUnvisited();
    if (justExpired.length > 0) {
      setImmediate(() => {
        refundExpiredBookings(justExpired).catch((err) =>
          console.error("[bookings] background refund error:", err.message)
        );
      });
    }

    let rows;
    if (req.user.role === "admin") {
      ({ rows } = await pool.query("SELECT id, patient_id, patient_name, doctor_id, doctor_name, hospital_name, date, session, token_number, session_id, payment_done, status, phone, complaint, patient_age, patient_area, patient_gender, patient_blood_group, close_reason, late_flag, late_eta_minutes, created_at FROM bookings WHERE archived = FALSE ORDER BY created_at DESC LIMIT 200"));
    } else if (req.user.role === "doctor") {
      ({ rows } = await pool.query(
        "SELECT id, patient_id, patient_name, doctor_id, doctor_name, hospital_name, date, session, token_number, session_id, payment_done, status, phone, complaint, patient_age, patient_area, patient_gender, patient_blood_group, close_reason, late_flag, late_eta_minutes, created_at FROM bookings WHERE doctor_id=$1 AND archived_doctor = FALSE ORDER BY date DESC, session ASC, token_number ASC LIMIT 5000",
        [req.user.doctorId]
      ));
    } else if (req.user.role === "hospital_admin") {
      const { rows: haRows } = await pool.query(
        "SELECT id FROM hospitals WHERE admin_user_id=$1",
        [req.user.id]
      );
      const hospitalId = haRows[0]?.id ?? null;
      if (!hospitalId) {
        return res.status(403).json({ error: "Hospital not found for this account" });
      }
      ({ rows } = await pool.query(
        `SELECT b.id, b.patient_id, b.patient_name, b.doctor_id, b.doctor_name, b.hospital_name,
                b.date, b.session, b.token_number, b.session_id, b.payment_done, b.status,
                b.phone, b.complaint, b.patient_age, b.close_reason, b.late_flag, b.late_eta_minutes, b.created_at,
                (SELECT u.uhid FROM users u WHERE u.id = b.patient_id) AS uhid
           FROM bookings b
           JOIN doctors d ON d.id = b.doctor_id
          WHERE d.hospital_id = $1
          ORDER BY b.date DESC, b.session ASC, b.token_number ASC
          LIMIT 5000`,
        [hospitalId]
      ));
    } else {
      ({ rows } = await pool.query(
        "SELECT id, patient_id, patient_name, doctor_id, doctor_name, hospital_name, date, session, token_number, session_id, payment_done, status, phone, complaint, patient_age, patient_area, patient_gender, patient_blood_group, close_reason, late_flag, late_eta_minutes, created_at, for_user_id FROM bookings WHERE (patient_id=$1 OR for_user_id=$1) AND archived = FALSE ORDER BY created_at DESC",
        [req.user.id]
      ));
    }
    res.json(rows.map(r => ({ ...row2booking(r), forMe: !!r.for_user_id && r.for_user_id === req.user.id })));
  } catch (err) {
    console.error("[bookings GET /]", err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── GET bookings for a session ────────────────────────────────────────────────
router.get("/session/:sessionId", requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      "SELECT id, patient_id, patient_name, doctor_id, doctor_name, hospital_name, date, session, token_number, session_id, payment_done, status, phone, complaint, patient_age, patient_area, patient_gender, patient_blood_group, close_reason, late_flag, late_eta_minutes, created_at, to_jsonb(bookings)->>'for_user_id' AS for_user_id FROM bookings WHERE session_id=$1 AND status!='cancelled' AND archived = FALSE ORDER BY token_number ASC",
      [req.params.sessionId]
    );
    // Staff see details only for their own hospital, doctors only for their own patients
    const u = req.user;
    const { rows: docs } = await pool.query("SELECT id, hospital_id FROM doctors WHERE id = ANY($1)", [rows.map(r => r.doctor_id)]);
    const hospitalOfDoctor = new Map(docs.map(d => [d.id, d.hospital_id]));
    res.json(rows.map(r => {
      // Patients see personal details only on their own bookings
      const mine = r.patient_id === req.user.id || r.for_user_id === req.user.id;
      const staff = u.role === "admin"
        || (u.role === "doctor" && u.doctorId === r.doctor_id)
        || (u.role !== "patient" && !!u.hospitalId && hospitalOfDoctor.get(r.doctor_id) === u.hospitalId);
      if (staff || mine) return row2booking(r);
      return row2booking({ ...r, patient_id: "", patient_name: "", phone: "", complaint: "", patient_age: null, patient_area: null, patient_gender: null, patient_blood_group: null, close_reason: null, late_flag: null, late_eta_minutes: null });
    }));
  } catch (err) {
    console.error("[bookings GET /session]", err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── POST create booking ───────────────────────────────────────────────────────
router.post("/", requireAuth, async (req, res) => {
  if (req.user.role !== "patient")
    return res.status(403).json({ error: "Only patients can create bookings" });

  const { doctorId, date, session, complaint = "", phone, patientName: submittedName = "", patientAge = null, patientArea = null, patientGender = null, patientBloodGroup = null } = req.body;
  if (!doctorId || !date || !session)
    return res.status(400).json({ error: "doctorId, date, and session are required" });

  const todayIST = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < todayIST)
    return res.status(400).json({ error: "Choose today or a future date" });

  const phoneValidation = validateRequiredIndianPhone(phone);
  if (!phoneValidation.ok) {
    return res.status(400).json({ error: phoneValidation.error });
  }

  // Everything in one transaction — atomic, no partial commits.
  // pg transactions need a single checked-out client for BEGIN/COMMIT/ROLLBACK.
  // FAMILY_ONLY_GUARD: booking for someone else must use a saved family member of this account.
  try {
    const typed = String(submittedName || "").trim().toLowerCase();
    const fmId = req.body.familyMemberId ? String(req.body.familyMemberId) : "";
    if (fmId) {
      const fm = await pool.query("SELECT name FROM family_members WHERE id=$1 AND user_id=$2 AND relation<>'Self'", [fmId, req.user.id]);
      if (!fm.rows[0] || String(fm.rows[0].name || "").trim().toLowerCase() !== typed)
        return res.status(400).json({ error: "Select a saved family member to book for someone else." });
    } else if (typed) {
      const own = await pool.query("SELECT name FROM users WHERE id=$1 UNION SELECT name FROM family_members WHERE user_id=$1 AND relation='Self'", [req.user.id]);
      if (!own.rows.some(r => String(r.name || "").trim().toLowerCase() === typed))
        return res.status(400).json({ error: "Select a saved family member to book for someone else." });
    }
  } catch (e) { return res.status(500).json({ error: "Could not verify patient" }); }

  const client = await pool.connect();
  try {
    const { rows: doctorRows } = await client.query("SELECT * FROM doctors WHERE id=$1", [doctorId]);
    const doctor = doctorRows[0];
    if (!doctor) { return res.status(404).json({ error: "Doctor not found" }); }
    if (!doctor.is_available || doctor.is_active === 0) { return res.status(409).json({ error: "Doctor is not available" }); }

    const { rows: hospitalRows } = await client.query(
      "SELECT name, is_free, rate_per_token FROM hospitals WHERE id=$1",
      [doctor.hospital_id]
    );
    const hospital = hospitalRows[0];
    if (!hospital || hospital.is_free !== 1) {
      return res.status(403).json({
        error: "This hospital requires payment for bookings. Use the payment flow instead.",
      });
    }
    const sessionId = `${doctorId}_${date}_${session}`;
    try { await assertSessionNotOnLeave(client, doctorId, date, session); } catch (lv) { return res.status(lv.status || 500).json({ error: lv.message, code: lv.code }); }
    const { rows: patientRows } = await client.query("SELECT name FROM users WHERE id=$1", [req.user.id]);
    const patient = patientRows[0];
    const id = `b_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

    let finalTokenNumber;

    try {
      await client.query("BEGIN");

      // Serialize all booking creation for this session. Postgres advisory
      // locks are per-transaction here (xact) and auto-release on COMMIT/
      // ROLLBACK. hashtext() turns the sessionId string into a stable bigint
      // key. This forces concurrent requests for the SAME session to queue
      // up one at a time, so two patients can never read the same count
      // and get the same token number.
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [sessionId]);

      // Fresh capacity check inside transaction (prevents race conditions)
      const { rows: countRows } = await client.query(
        "SELECT COUNT(*) as c FROM bookings WHERE session_id=$1 AND payment_done=1 AND status!='cancelled'",
        [sessionId]
      );
      const count = Number(countRows[0].c);
      const capacity = getSessionCapacity(doctor, date, session);
      if (count >= capacity)
        throw Object.assign(new Error("This session is fully booked"), { status: 409 });

      const { rows: dupRows } = await client.query(
        "SELECT id FROM bookings WHERE session_id=$1 AND patient_id=$2 AND status!='cancelled' AND lower(btrim(patient_name))=lower(btrim($3)) AND (patient_year_of_birth IS NULL OR $4::int IS NULL OR patient_year_of_birth=$4::int)",
        [sessionId, req.user.id, (submittedName || patient?.name || "Unknown"), birthYearFrom(req.body)]
      );
      if (dupRows[0])
        throw Object.assign(new Error("You already have a booking for this patient in this session"), { status: 409 });

      const { rows: maxRows } = await client.query("SELECT COALESCE(MAX(token_number), 0) AS m FROM bookings WHERE session_id=$1 AND token_number<1000", [sessionId]);
      finalTokenNumber = Number(maxRows[0].m) + 1;
      const bookingYob = birthYearFrom(req.body);
      const bookingYobAge = bookingYob != null ? new Date().getFullYear() - bookingYob : null;

      await client.query(
        `INSERT INTO bookings
          (id, patient_id, patient_name, doctor_id, doctor_name, hospital_name,
           date, session, token_number, session_id, payment_done, status, phone, complaint, patient_age, patient_year_of_birth, patient_area, rate_per_token, patient_gender, patient_blood_group)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,1,'confirmed',$11,$12,$13,$14,$15,$16,$17,$18)`,
        [
          id, req.user.id, (submittedName || patient?.name || "Unknown"),
          doctorId, doctor.name, hospital?.name || "Unknown",
          date, session, finalTokenNumber, sessionId, phoneValidation.phone, complaint,
          bookingYobAge != null ? bookingYobAge : (patientAge != null && patientAge !== "" ? Number(patientAge) : null),
          bookingYob,
          patientArea,
          hospital.rate_per_token,
          ["Male", "Female", "Other"].includes(patientGender) ? patientGender : null,
          ["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-", "Unknown"].includes(patientBloodGroup) ? patientBloodGroup : null,
        ]
      );

      if (req.body.familyMemberId) {
        await client.query("UPDATE bookings SET for_user_id=(SELECT linked_user_id FROM family_members WHERE id=$1 AND user_id=$2 AND relation<>'Self') WHERE id=$3", [String(req.body.familyMemberId), req.user.id, id]);
      }
      logAccess(req, { action: "booking.created", resourceType: "booking", resourceId: id, patientId: req.user.id });
      // Update or create token state
      const { rows: existingRows } = await client.query(
        "SELECT * FROM token_states WHERE session_id=$1",
        [sessionId]
      );
      const existing = existingRows[0];
      if (existing) {
        const statuses = JSON.parse(existing.token_statuses || "{}");
        statuses[finalTokenNumber] = "red";
        await client.query(
          `UPDATE token_states SET token_statuses=$1, priority_slots=$2,
           current_token=$3, next_token=$4, is_closed=$5, updated_at=now()
           WHERE session_id=$6`,
          [
            JSON.stringify(statuses), existing.priority_slots,
            existing.current_token, existing.next_token, existing.is_closed, sessionId,
          ]
        );
      } else {
        const statuses = JSON.stringify({ [finalTokenNumber]: "red" });
        await client.query(
          "INSERT INTO token_states (session_id, doctor_id, date, session, token_statuses) VALUES ($1,$2,$3,$4,$5)",
          [sessionId, doctorId, date, session, statuses]
        );
      }

      await client.query("COMMIT");
    } catch (txErr) {
      await client.query("ROLLBACK");
      throw txErr;
    }

    broadcast(sessionId, { type: "token_booked", tokenNumber: finalTokenNumber, sessionId });

    const { rows: bookingRows } = await client.query("SELECT * FROM bookings WHERE id=$1", [id]);
    const booking = row2booking(bookingRows[0]);
    console.log(`[bookings] created id=${id} token=${finalTokenNumber} session=${sessionId}`);
    res.status(201).json(booking);

  } catch (err) {
    console.error("[bookings POST]", err.message);
    res.status(err.status || 500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// ── PATCH booking status ──────────────────────────────────────────────────────
// Doctors change only their own bookings, staff only their own hospital's
async function requireOwnBooking(req, res, next) {
  try {
    const u = req.user;
    if (u.role === "admin") return next();
    const { rows } = await pool.query("SELECT b.doctor_id, d.hospital_id FROM bookings b JOIN doctors d ON d.id = b.doctor_id WHERE b.id=$1", [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: "Booking not found" });
    const ok = u.role === "doctor" ? u.doctorId === rows[0].doctor_id : !!u.hospitalId && u.hospitalId === rows[0].hospital_id;
    if (!ok) return res.status(403).json({ error: "Not your booking" });
    next();
  } catch (e) { res.status(500).json({ error: "Could not check access" }); }
}

router.patch("/:id/status", requireDoctorOrAdmin, requireOwnBooking, async (req, res) => {
  try {
    const { status } = req.body;
    const valid = ["confirmed","completed","unvisited","cancelled"];
    if (!valid.includes(status))
      return res.status(400).json({ error: `Status must be one of: ${valid.join(", ")}` });

    const result = await pool.query("UPDATE bookings SET status=$1 WHERE id=$2", [status, req.params.id]);
    if (result.rowCount === 0)
      return res.status(404).json({ error: "Booking not found" });

    const { rows } = await pool.query("SELECT * FROM bookings WHERE id=$1", [req.params.id]);
    logAccess(req, { action: "booking.status_changed", resourceType: "booking", resourceId: req.params.id, meta: { status } });
    res.json(row2booking(rows[0]));
  } catch (err) {
    console.error("[bookings PATCH]", err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── GET stats ─────────────────────────────────────────────────────────────────
router.get("/stats/summary", requireAdmin, async (req, res) => {
  try {
    const [hospitals, doctors, patients, bookings, activeSessions] = await Promise.all([
      pool.query("SELECT COUNT(*) as c FROM hospitals"),
      pool.query("SELECT COUNT(*) as c FROM doctors"),
      pool.query("SELECT COUNT(*) as c FROM users WHERE role='patient'"),
      pool.query("SELECT COUNT(*) as c FROM bookings"),
      pool.query("SELECT COUNT(*) as c FROM token_states WHERE is_closed=0 AND current_token IS NOT NULL"),
    ]);

    res.json({
      totalHospitals: Number(hospitals.rows[0].c),
      totalDoctors:   Number(doctors.rows[0].c),
      totalPatients:  Number(patients.rows[0].c),
      totalBookings:  Number(bookings.rows[0].c),
      activeSessions: Number(activeSessions.rows[0].c),
    });
  } catch (err) {
    console.error("[bookings stats]", err.message);
    res.status(500).json({ error: err.message });
  }
});


// ── POST mark running late ────────────────────────────────────────────────────
router.post("/:id/mark-late", requireAuth, async (req, res) => {
  if (req.user.role !== "patient")
    return res.status(403).json({ error: "Only patients can mark themselves as late" });

  const etaMinutes = Number(req.body.etaMinutes);
  if (!Number.isInteger(etaMinutes) || etaMinutes <= 0 || etaMinutes > 180)
    return res.status(400).json({ error: "etaMinutes must be a positive integer (max 180 minutes)" });

  try {
    const { rows } = await pool.query(
      "SELECT * FROM bookings WHERE id=$1 AND patient_id=$2",
      [req.params.id, req.user.id]
    );
    const booking = rows[0];
    if (!booking) return res.status(404).json({ error: "Booking not found" });
    if (booking.status !== "confirmed")
      return res.status(400).json({ error: "This booking is no longer active" });

    await pool.query(
      "UPDATE bookings SET late_flag=1, late_eta_minutes=$1, late_marked_at=now() WHERE id=$2",
      [etaMinutes, req.params.id]
    );

    broadcast(booking.session_id, {
      type: "patient_late",
      sessionId: booking.session_id,
      tokenNumber: booking.token_number,
      patientName: booking.patient_name,
      etaMinutes,
    });

    res.json({ success: true, etaMinutes });
  } catch (err) {
    console.error("[bookings mark-late]", err.message);
    res.status(500).json({ error: err.message });
  }
});


// ---- Patient follow-up reminders ----
router.get("/follow-ups/mine", requireAuth, async (req, res) => {
  try {
    const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
    const ms = (s) => { const [y, m, dd] = String(s).slice(0, 10).split("-").map(Number); return Date.UTC(y, m - 1, dd); };
    const minDate = new Date(ms(today) - 60 * 86400000).toISOString().slice(0, 10);
    const { rows } = await pool.query(
      `SELECT b.id, b.doctor_id, b.doctor_name, b.hospital_name, b.patient_name, b.date,
              b.follow_up_days, b.follow_up_date, d.hospital_id
         FROM bookings b
         LEFT JOIN doctors d ON d.id = b.doctor_id
        WHERE b.patient_id = $1 AND b.status = 'completed'
          AND b.follow_up_date IS NOT NULL
          AND b.follow_up_date >= $2
          AND NOT EXISTS (
            SELECT 1 FROM bookings n
             WHERE n.doctor_id = b.doctor_id AND n.patient_id = b.patient_id
               AND lower(btrim(n.patient_name)) = lower(btrim(b.patient_name))
               AND n.id <> b.id AND n.status IN ('confirmed','completed')
               AND n.created_at > b.created_at)
        ORDER BY b.follow_up_date ASC`,
      [req.user.id, today]
    );
    res.json(rows.map((r) => {
      const over = Math.round((ms(today) - ms(r.follow_up_date)) / 86400000);
      return {
        bookingId: r.id, doctorId: r.doctor_id, doctorName: r.doctor_name,
        hospitalId: r.hospital_id, hospitalName: r.hospital_name,
        patientName: r.patient_name, visitDate: r.date,
        followUpDays: r.follow_up_days, followUpDate: r.follow_up_date,
        state: over === 0 ? "due_today" : "upcoming", daysLeft: Math.max(-over, 0), daysOverdue: 0,
      };
    }));
  } catch (err) {
    console.error("[bookings follow-ups/mine]", err.message);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
