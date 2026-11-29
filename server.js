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
//  - Leave requests are recorded locally with POST /leave.
//
// Two modes:
//  - LIVE: a Firebase service-account key exists at FIREBASE_SERVICE_ACCOUNT_PATH
//    (default ./service-account.json) — real FCM pushes are sent.
//  - DRY-RUN: no service-account key — the server still starts and polls, and
//    logs exactly what it WOULD have sent, prefixed with DRY-RUN. Nothing is
//    sent anywhere.
//
// This server only READS from Firestore (public REST reads, no auth needed
// for reads in this project). It never writes to Firebase.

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

function normReg(v) {
  return String(v == null ? "" : v).replace(/[^0-9]/g, "");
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

app.post("/leave", (req, res) => {
  const regNo = normReg(req.body && req.body.regNo);
  const fromDate = String((req.body && req.body.fromDate) || "").trim();
  const toDate = String((req.body && req.body.toDate) || "").trim();
  const reason = String((req.body && req.body.reason) || "").trim();
  if (!regNo) return res.status(400).json({ ok: false, error: "regNo is required" });
  if (!fromDate || !toDate) {
    return res.status(400).json({ ok: false, error: "fromDate and toDate are required" });
  }
  const list = readJson(LEAVE_FILE, []);
  list.push({ regNo, fromDate, toDate, reason, status: "pending", createdAt: new Date().toISOString() });
  writeJson(LEAVE_FILE, list);
  res.json({ ok: true, message: "Leave request recorded. Teacher approval needs the MASC app to read these requests." });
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
