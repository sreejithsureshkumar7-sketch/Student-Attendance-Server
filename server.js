// Attendance push-notification server for the Student Attendance Check app.
// MASC (Madha Arts and Science College) — Firebase project college-attendance-syste-62e89.
//
// What it does:
//  - Polls the MASC Firestore `attendance` collection every POLL_MINUTES.
//  - When a teacher marks new attendance, it sends an FCM push to that
//    student's registered phone token ("Attendance marked — Present, Maths, 2026-11-29").
//  - If the student's percentage drops below 75%, it sends a second push
//    ("Attendance low — your attendance is now 72%").
//  - Students register their phone's FCM token with POST /register-token.
//  - Leave requests are recorded locally with POST /leave, and also in
//    Firestore `studentLeaveRequests` (live mode) — the SAME collection the
//    Madha app and the Student-Attendance-Check app use — where a teacher
//    can accept or reject them from GET /teacher/leaves. One shared
//    collection is the single source of truth, so a leave applied in the
//    student app shows on the teacher page, and a decision made there is
//    visible back in the student app and in the Madha app.
//  - POST /set-dob sets a student's date of birth (DDMM or DDMMYYYY) after
//    verifying the phone number saved in the MASC student record.
//
// Two modes:
//  - LIVE: a Firebase service-account key exists at FIREBASE_SERVICE_ACCOUNT_PATH
//    (default ./service-account.json) — real FCM pushes are sent.
//  - DRY-RUN: no service-account key — the server still starts and polls, and
//    logs exactly what it WOULD have sent, prefixed with DRY-RUN. Nothing is
//    sent anywhere.
//
// This server reads from Firestore through the public REST API (no auth
// needed for reads in this project). It also WRITES two things through the
// same REST API: the `dob` field on a student doc (POST /set-dob, only
// after the phone number in that student's MASC record is verified) and
// leave requests in the `studentLeaveRequests` collection (POST /leave,
// POST /leave/:id/decision) — the same collection the Madha app and the
// Student-Attendance-Check app read and write, so all three stay in sync.
// (The old `leaveRequests` collection is the Madha app's STAFF leave list;
// student leaves must never be written there, or they would show up as
// staff leave.)
//
// NOTE (verified 2026-12-03): the Firebase service-account key's Admin SDK
// calls are rejected with 7 PERMISSION_DENIED — the service account has no
// Firestore or FCM IAM permission on this project — so the Admin SDK is NOT
// used for any Firestore read/write here. The REST API is used instead:
// the project's Firestore rules allow unauthenticated reads and writes
// (verified live: REST create/PATCH/DELETE all returned 200). That also
// means anyone who knows the REST endpoint could write directly, so the
// phone check in POST /set-dob is the only gate on dob writes; the project
// owner should tighten the Firestore rules and/or grant the service
// account a Firestore role. FCM pushes still go through the Admin SDK and
// will fail until the service account is granted the FCM permission.

"use strict";

const express = require("express");
const fs = require("fs");
const path = require("path");

const PORT = parseInt(process.env.PORT || "3000", 10);
const POLL_MINUTES = parseFloat(process.env.POLL_MINUTES || "5") || 5;
const SERVICE_ACCOUNT_PATH = process.env.FIREBASE_SERVICE_ACCOUNT_PATH ||
  path.join(__dirname, "service-account.json");

const PROJECT = "college-attendance-syste-62e89";
const FIRESTORE_BASE =
  "https://firestore.googleapis.com/v1/projects/" + PROJECT +
  "/databases/(default)/documents";

const TOKENS_FILE = path.join(__dirname, "tokens.json");
const SEEN_FILE = path.join(__dirname, "seen.json");
const LEAVE_FILE = path.join(__dirname, "leave-requests.json");

// ---------------------------------------------------------------------------
// Mode: live (FCM) or dry-run (log only)
// ---------------------------------------------------------------------------
let admin = null;
let mode = "dry-run";
if (fs.existsSync(SERVICE_ACCOUNT_PATH)) {
  try {
    admin = require("firebase-admin");
    const serviceAccount = require(SERVICE_ACCOUNT_PATH);
    admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
    mode = "live";
    console.log("[server] Live mode — FCM enabled (service account found).");
  } catch (err) {
    console.error("[server] Service account found but could not be loaded:", err.message);
    console.error("[server] Falling back to dry-run mode.");
    admin = null;
    mode = "dry-run";
  }
} else {
  console.log("[server] Dry-run mode — no service-account.json found at " + SERVICE_ACCOUNT_PATH);
  console.log("[server] Polls will run and pushes will be LOGGED, not sent.");
}

// ---------------------------------------------------------------------------
// Small JSON-file helpers (tokens, seen records, leave requests)
// ---------------------------------------------------------------------------
function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (_) {
    return fallback;
  }
}
function writeJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n", "utf8");
}

// state: { seenIds: [docId, ...], lastPct: { studentId: pct } }
let state = readJson(SEEN_FILE, { seenIds: [], lastPct: {} });
if (!Array.isArray(state.seenIds)) state.seenIds = [];
if (!state.lastPct || typeof state.lastPct !== "object") state.lastPct = {};
let attendanceRecordsSeen = 0;

// ---------------------------------------------------------------------------
// Firestore REST helpers (public reads)
// ---------------------------------------------------------------------------
function fieldValue(v) {
  if (!v || typeof v !== "object") return null;
  if ("stringValue" in v) return v.stringValue;
  if ("integerValue" in v) return parseInt(v.integerValue, 10);
  if ("doubleValue" in v) return v.doubleValue;
  if ("booleanValue" in v) return v.booleanValue;
  if ("timestampValue" in v) return v.timestampValue;
  return null;
}

function docToObject(doc) {
  const out = { id: doc.name.split("/").pop() };
  for (const [k, v] of Object.entries(doc.fields || {})) out[k] = fieldValue(v);
  return out;
}

async function fetchCollection(name) {
  const all = [];
  let pageToken = "";
  do {
    let url = FIRESTORE_BASE + "/" + name + "?pageSize=300";
    if (pageToken) url += "&pageToken=" + encodeURIComponent(pageToken);
    const res = await fetch(url);
    if (!res.ok) throw new Error("Firestore read failed for " + name + ": HTTP " + res.status);
    const data = await res.json();
    for (const doc of data.documents || []) all.push(docToObject(doc));
    pageToken = data.nextPageToken || "";
  } while (pageToken);
  return all;
}

// ---------------------------------------------------------------------------
// Firestore REST helpers (writes — see header note on why REST, not Admin SDK)
// ---------------------------------------------------------------------------
function toFirestoreFields(obj) {
  const fields = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    if (v instanceof Date) fields[k] = { timestampValue: v.toISOString() };
    else fields[k] = { stringValue: String(v) };
  }
  return fields;
}

async function restCreateDoc(collection, obj) {
  const res = await fetch(FIRESTORE_BASE + "/" + collection, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ fields: toFirestoreFields(obj) }),
  });
  if (!res.ok) throw new Error("Firestore create failed for " + collection + ": HTTP " + res.status + " " + (await res.text()).slice(0, 200));
  const data = await res.json();
  return data.name.split("/").pop();
}

async function restPatchDoc(collection, id, obj) {
  const mask = Object.keys(obj).map((k) => "updateMask.fieldPaths=" + encodeURIComponent(k)).join("&");
  const res = await fetch(
    FIRESTORE_BASE + "/" + collection + "/" + encodeURIComponent(id) + "?" + mask,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fields: toFirestoreFields(obj) }),
    }
  );
  if (!res.ok) throw new Error("Firestore update failed for " + collection + "/" + id + ": HTTP " + res.status + " " + (await res.text()).slice(0, 200));
}

async function restGetDoc(collection, id) {
  const res = await fetch(FIRESTORE_BASE + "/" + collection + "/" + encodeURIComponent(id));
  if (res.status === 404) return null;
  if (!res.ok) throw new Error("Firestore read failed for " + collection + "/" + id + ": HTTP " + res.status);
  return docToObject(await res.json());
}

function normReg(v) {
  return String(v == null ? "" : v).replace(/[^0-9]/g, "");
}

// Last 10 digits of a phone number, so +91, spaces and dashes all match.
function normPhone(v) {
  const digits = String(v == null ? "" : v).replace(/[^0-9]/g, "");
  return digits.slice(-10);
}

// Seconds-since-epoch for a Firestore Timestamp / Date / string, for sorting.
function createdAtSeconds(v) {
  if (!v) return 0;
  if (typeof v.toDate === "function") return v.toDate().getTime() / 1000;
  if (typeof v.seconds === "number") return v.seconds;
  if (typeof v._seconds === "number") return v._seconds;
  const d = new Date(v);
  return isNaN(d.getTime()) ? 0 : d.getTime() / 1000;
}

function escapeHtml(v) {
  return String(v == null ? "" : v)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Find a student doc by Register Number via the REST API (public read).
// Returns { id, data } or null.
async function findStudentByRegNo(regNo) {
  const wanted = normReg(regNo);
  if (!wanted) return null;
  const students = await fetchCollection("students");
  const student = students.find((s) => normReg(s.regNo) === wanted);
  return student ? { id: student.id, data: student } : null;
}

function statusClass(status) {
  const s = String(status || "").trim().toLowerCase();
  if (s === "present") return "present";
  if (s === "late") return "late";
  return "absent";
}

function computeStats(records) {
  const total = records.length;
  const present = records.filter((r) => statusClass(r.status) === "present").length;
  const pct = total ? Math.round((present / total) * 100) : null;
  const bySubject = {};
  for (const r of records) {
    const sub = r.subject || "General";
    if (!bySubject[sub]) bySubject[sub] = { total: 0, present: 0 };
    bySubject[sub].total++;
    if (statusClass(r.status) === "present") bySubject[sub].present++;
  }
  const perSubject = {};
  for (const [sub, s] of Object.entries(bySubject)) {
    perSubject[sub] = {
      total: s.total,
      present: s.present,
      percentage: s.total ? Math.round((s.present / s.total) * 100) : null,
    };
  }
  return { total, present, percentage: pct, perSubject };
}

// ---------------------------------------------------------------------------
// Push sending (live) / logging (dry-run)
// ---------------------------------------------------------------------------
async function sendPush(token, title, body) {
  if (mode === "live" && admin) {
    try {
      await admin.messaging().send({ token, notification: { title, body } });
      console.log("[push] SENT to " + token.slice(0, 12) + "... : " + title + " — " + body);
      return true;
    } catch (err) {
      console.error("[push] FAILED for token " + token.slice(0, 12) + "... :", err.message);
      return false;
    }
  }
  console.log("[DRY-RUN] Would send push to token " + token.slice(0, 12) + "... : " + title + " — " + body);
  return true;
}

async function notifyStudent(student, record, newPct, tokens) {
  const token = tokens[student.regNo] || tokens[normReg(student.regNo)];
  if (!token) {
    console.log("[notify] No registered token for " + student.name +
      " (regNo " + student.regNo + ") — skipping push.");
    return;
  }
  const status = statusClass(record.status);
  const label = status === "present" ? "Present" : status === "late" ? "Late" : "Absent";
  await sendPush(
    token,
    "Attendance marked",
    label + " — " + (record.subject || "Class") + ", " + (record.date || "today")
  );
  // Low-attendance alert: only on crossing from >=75% (or first sight) to below 75%.
  const prev = state.lastPct[student.id];
  if (newPct !== null && newPct < 75 && (prev === undefined || prev >= 75)) {
    await sendPush(
      token,
      "Attendance low",
      "Your attendance is now " + newPct + "% — below the 75% minimum. Attend regularly."
    );
  }
}

// ---------------------------------------------------------------------------
// Poller: detect new attendance records and notify
// ---------------------------------------------------------------------------
async function pollOnce() {
  try {
    const [students, attendance] = await Promise.all([
      fetchCollection("students"),
      fetchCollection("attendance"),
    ]);
    attendanceRecordsSeen = attendance.length;
    const byId = {};
    for (const s of students) byId[s.id] = s;

    const seen = new Set(state.seenIds);
    const fresh = attendance.filter((r) => !seen.has(r.id));
    if (fresh.length === 0) {
      console.log("[poll] " + attendance.length + " attendance records, 0 new. Nothing to send.");
      return;
    }
    console.log("[poll] " + attendance.length + " attendance records, " + fresh.length + " new.");

    const tokens = readJson(TOKENS_FILE, {});
    for (const record of fresh) {
      seen.add(record.id);
      const student = byId[record.studentId] ||
        students.find((s) =>
          normReg(s.roll) === normReg(record.roll) &&
          String(s.name || "").toLowerCase() === String(record.name || "").toLowerCase());
      if (!student) {
        console.log("[poll] New record " + record.id + " has no matching student — skipped.");
        continue;
      }
      const mine = attendance.filter((r) => r.studentId === student.id);
      const stats = computeStats(mine);
      await notifyStudent(student, record, stats.percentage, tokens);
      state.lastPct[student.id] = stats.percentage;
    }
    state.seenIds = Array.from(seen);
    writeJson(SEEN_FILE, state);
  } catch (err) {
    console.error("[poll] Failed:", err.message);
  }
}

// ---------------------------------------------------------------------------
// Express app
// ---------------------------------------------------------------------------
const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true })); // teacher-page Accept/Reject forms

app.get("/health", (req, res) => {
  res.json({ ok: true, mode, attendanceRecordsSeen });
});

app.post("/register-token", (req, res) => {
  const regNo = normReg(req.body && req.body.regNo);
  const fcmToken = String((req.body && req.body.fcmToken) || "").trim();
  if (!regNo) return res.status(400).json({ ok: false, error: "regNo is required" });
  if (!fcmToken) return res.status(400).json({ ok: false, error: "fcmToken is required" });
  const tokens = readJson(TOKENS_FILE, {});
  tokens[regNo] = fcmToken; // one token per regNo; re-register replaces it
  writeJson(TOKENS_FILE, tokens);
  res.json({ ok: true, regNo, mode });
});

app.get("/attendance/:regNo", async (req, res) => {
  try {
    const wanted = normReg(req.params.regNo);
    const students = await fetchCollection("students");
    const student = students.find((s) => normReg(s.regNo) === wanted);
    if (!student) {
      return res.status(404).json({ ok: false, error: "No student with this Register Number" });
    }
    const attendance = await fetchCollection("attendance");
    const mine = attendance.filter((r) => {
      if (r.studentId) return r.studentId === student.id;
      return normReg(r.roll) === normReg(student.roll) &&
        String(r.name || "").toLowerCase() === String(student.name || "").toLowerCase();
    });
    const stats = computeStats(mine);
    res.json({
      ok: true,
      student: {
        name: student.name,
        regNo: student.regNo,
        roll: student.roll,
        department: student.department,
        year: student.year,
        section: student.section,
      },
      records: mine,
      total: stats.total,
      present: stats.present,
      percentage: stats.percentage,
      perSubject: stats.perSubject,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// POST /set-dob { regNo, phone, dob }
// Sets the student's date of birth (DDMM or DDMMYYYY, digits only) — but
// ONLY after the supplied phone matches the phone saved in that student's
// MASC record (compared as last 10 digits, so +91 / spaces match).
// A dob is never accepted for a regNo whose phone was not verified.
app.post("/set-dob", async (req, res) => {
  try {
    const regNo = normReg(req.body && req.body.regNo);
    const phone = String((req.body && req.body.phone) || "").trim();
    const dob = String((req.body && req.body.dob) || "").trim();
    if (!regNo) return res.status(400).json({ ok: false, error: "regNo is required" });
    if (!phone) return res.status(400).json({ ok: false, error: "phone is required" });
    if (!/^\d{4}$/.test(dob) && !/^\d{8}$/.test(dob)) {
      return res.status(400).json({ ok: false, error: "dob must be 4 digits (DDMM) or 8 digits (DDMMYYYY), digits only" });
    }
    const student = await findStudentByRegNo(regNo);
    if (!student) {
      return res.status(400).json({ ok: false, error: "No student with this Register Number" });
    }
    const savedPhone = normPhone(student.data.phone);
    if (!savedPhone || normPhone(phone) !== savedPhone) {
      return res.status(400).json({ ok: false, error: "Phone number does not match the number saved for this Register Number" });
    }
    await restPatchDoc("students", student.id, { dob });
    res.json({ ok: true });
  } catch (err) {
    console.error("[set-dob] Failed:", err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/leave", async (req, res) => {
  const regNo = normReg(req.body && req.body.regNo);
  // The v1.9.3 app sends dates as {from, to}; older callers use
  // {fromDate, toDate}. Accept both; the Firestore doc always gets
  // fromDate and toDate filled in.
  const fromDate = String((req.body && (req.body.fromDate || req.body.from)) || "").trim();
  const toDate = String((req.body && (req.body.toDate || req.body.to)) || "").trim();
  const reason = String((req.body && req.body.reason) || "").trim();
  if (!regNo) return res.status(400).json({ ok: false, error: "regNo is required" });
  if (!fromDate || !toDate) {
    return res.status(400).json({ ok: false, error: "fromDate and toDate are required" });
  }
  // 1) Existing behaviour, unchanged: append to the local JSON file.
  const list = readJson(LEAVE_FILE, []);
  list.push({ regNo, fromDate, toDate, reason, status: "pending", createdAt: new Date().toISOString() });
  writeJson(LEAVE_FILE, list);

  // 2) NEW: also write to Firestore `studentLeaveRequests` (REST API) —
  // the SAME collection the Madha app and the Student-Attendance-Check
  // app use, with the same field shape, so the teacher page, the Madha
  // Student Leave page and the student app all see the same leave and
  // the same decision. (Do NOT write to `leaveRequests` — that is the
  // Madha app's staff-leave list.)
  // Resolve student details from the MASC record when possible; unknown
  // regNos are still stored, with studentName "Unknown".
  let firestoreId = null;
  try {
    let studentName = "Unknown";
    let studentId = "";
    let roll = "";
    let department = "";
    let year = "";
    let section = "";
    try {
      const student = await findStudentByRegNo(regNo);
      if (student) {
        studentId = student.id;
        studentName = student.data.name || "Unknown";
        roll = student.data.roll == null ? "" : String(student.data.roll);
        department = student.data.department || "";
        year = student.data.year == null ? "" : String(student.data.year);
        section = student.data.section || "";
      }
    } catch (lookupErr) {
      console.error("[leave] Student lookup failed:", lookupErr.message);
    }
    firestoreId = await restCreateDoc("studentLeaveRequests", {
      studentId,
      studentName,
      roll,
      department,
      year,
      section,
      date: fromDate,
      fromDate,
      toDate,
      reason,
      status: "Pending",
      decidedBy: "",
      decidedAt: "",
      submittedBy: regNo,
      createdAt: new Date(),
    });
  } catch (err) {
    console.error("[leave] Firestore write failed:", err.message);
    return res.status(500).json({ ok: false, error: "Leave recorded locally but Firestore write failed: " + err.message });
  }
  res.json({
    ok: true,
    message: "Leave request recorded. It shows on the teacher page (/teacher/leaves), in the Madha app Student Leave page, and back in the student app once decided.",
    id: firestoreId,
    firestoreId,
  });
});

// GET /teacher/leaves — simple server-rendered page for teachers to review
// leave requests from Firestore `studentLeaveRequests` (the same collection
// the Madha app and the Student-Attendance-Check app use), newest first,
// with Accept / Reject buttons. Reg No comes from `submittedBy` (the
// student's Register Number, as the student app writes it) falling back to
// `roll`. Dates come from fromDate/toDate, falling back to `date` for
// single-day leaves applied in the Madha app. Status is compared
// case-insensitively because the apps store "Pending"/"Accepted"/"Rejected".
// NOTE: no login on this page — anyone with the URL can see the requests
// and change their status. Keep the URL private to staff.
app.get("/teacher/leaves", async (req, res) => {
  try {
    const leaves = await fetchCollection("studentLeaveRequests");
    leaves.sort((a, b) => createdAtSeconds(b.createdAt) - createdAtSeconds(a.createdAt));
    const rows = leaves.map((l) => {
      const status = String(l.status || "Pending");
      const isPending = status.trim().toLowerCase() === "pending";
      const fromDate = l.fromDate || l.date || "";
      const toDate = l.toDate || l.date || "";
      return "<tr>" +
        "<td>" + escapeHtml(l.studentName || "Unknown") + "</td>" +
        "<td>" + escapeHtml(l.submittedBy || l.roll || "") + "</td>" +
        "<td>" + escapeHtml(l.department || "") + "</td>" +
        "<td>" + escapeHtml(l.year || "") + "</td>" +
        "<td>" + escapeHtml(fromDate) + " to " + escapeHtml(toDate) + "</td>" +
        "<td>" + escapeHtml(l.reason || "") + "</td>" +
        "<td>" + escapeHtml(status) + "</td>" +
        "<td>" +
        (isPending
          ? "<form method=\"POST\" action=\"/leave/" + escapeHtml(l.id) + "/decision\" style=\"display:inline\">" +
            "<input type=\"hidden\" name=\"status\" value=\"accepted\">" +
            "<button type=\"submit\">Accept</button></form> " +
            "<form method=\"POST\" action=\"/leave/" + escapeHtml(l.id) + "/decision\" style=\"display:inline\">" +
            "<input type=\"hidden\" name=\"status\" value=\"rejected\">" +
            "<button type=\"submit\">Reject</button></form>"
          : "—") +
        "</td></tr>";
    }).join("\n");
    res.send(
      "<!doctype html><html><head><meta charset=\"utf-8\"><title>Teacher — Leave Requests</title>" +
      "<style>body{font-family:sans-serif;margin:24px}table{border-collapse:collapse;width:100%}th,td{border:1px solid #ccc;padding:8px;text-align:left}th{background:#eee}</style>" +
      "</head><body><h1>Leave Requests</h1>" +
      (leaves.length === 0
        ? "<p>No leave requests yet.</p>"
        : "<table><tr><th>Student</th><th>Reg No</th><th>Department</th><th>Year</th><th>Dates</th><th>Reason</th><th>Status</th><th>Decision</th></tr>" + rows + "</table>") +
      "</body></html>"
    );
  } catch (err) {
    console.error("[teacher/leaves] Failed:", err.message);
    res.status(500).send("Failed to load leave requests: " + escapeHtml(err.message));
  }
});

// POST /leave/:id/decision { status: "accepted" | "rejected" }
// Updates the Firestore `studentLeaveRequests` doc — the same collection
// the Madha app and the student app read — with the Madha convention
// "Accepted"/"Rejected" plus decidedBy/decidedAt, so the decision shows
// in the Madha Student Leave page and back in the student app.
// Form posts from the teacher page are redirected back to /teacher/leaves;
// JSON callers get { ok: true }.
app.post("/leave/:id/decision", async (req, res) => {
  try {
    const status = String((req.body && req.body.status) || "").trim().toLowerCase();
    if (status !== "accepted" && status !== "rejected") {
      return res.status(400).json({ ok: false, error: "status must be \"accepted\" or \"rejected\"" });
    }
    const existing = await restGetDoc("studentLeaveRequests", req.params.id);
    if (!existing) {
      return res.status(400).json({ ok: false, error: "Unknown leave request id" });
    }
    await restPatchDoc("studentLeaveRequests", req.params.id, {
      status: status === "accepted" ? "Accepted" : "Rejected",
      decidedBy: "teacher",
      decidedAt: new Date(),
    });
    if (req.is("application/x-www-form-urlencoded") || req.is("multipart/form-data")) {
      return res.redirect(303, "/teacher/leaves");
    }
    res.json({ ok: true });
  } catch (err) {
    console.error("[leave/decision] Failed:", err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ---------------------------------------------------------------------------
// Start: poll once at startup, then every POLL_MINUTES
// ---------------------------------------------------------------------------
app.listen(PORT, () => {
  console.log("[server] Attendance server listening on port " + PORT + " (mode: " + mode + ")");
  console.log("[server] Polling Firestore every " + POLL_MINUTES + " minute(s).");
  pollOnce();
  setInterval(pollOnce, POLL_MINUTES * 60 * 1000);
});
