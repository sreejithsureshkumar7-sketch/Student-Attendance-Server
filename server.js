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
const crypto = require("crypto");

const PORT = parseInt(process.env.PORT || "3000", 10);
const POLL_MINUTES = parseFloat(process.env.POLL_MINUTES || "15") || 15;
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
    // Read attendance FIRST: if nothing is new, skip the students fetch
    // entirely. The old code fetched all 282 students on every poll
    // even when nothing had changed (v1.13 read fix).
    const attendance = await fetchCollection("attendance");
    attendanceRecordsSeen = attendance.length;
    const seen = new Set(state.seenIds);
    const fresh = attendance.filter((r) => !seen.has(r.id));
    if (fresh.length === 0) {
      console.log("[poll] " + attendance.length + " attendance records, 0 new. Nothing to send.");
      return;
    }
    console.log("[poll] " + attendance.length + " attendance records, " + fresh.length + " new.");
    const students = await fetchCollection("students");
    const byId = {};
    for (const s of students) byId[s.id] = s;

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

// ---------------------------------------------------------------------------
// Teacher-page login (security fix 2026-12-17)
// /teacher/leaves used to have NO login — anyone with the URL could see
// student leaves and Accept/Reject them. Now teachers log in with the same
// username/password as the Madha app (checked against the Firestore `users`
// collection). The session is an HMAC-signed cookie; the secret is random
// per server boot, so a redeploy/restart simply asks teachers to log in
// again. This only gates who can see and decide requests — it does not
// change any leave/student data.
// ---------------------------------------------------------------------------
const SESSION_SECRET = crypto.randomBytes(32);
const SESSION_COOKIE = "teacher_session";
const SESSION_MAX_AGE_MS = 12 * 60 * 60 * 1000; // 12 hours
const TEACHER_ROLES = ["admin", "hod", "staff", "cr", "incharge"];

function makeSessionToken(username, role) {
  const payload = Buffer.from(JSON.stringify({
    u: username, r: role, exp: Date.now() + SESSION_MAX_AGE_MS,
  })).toString("base64url");
  const sig = crypto.createHmac("sha256", SESSION_SECRET).update(payload).digest("hex");
  return payload + "." + sig;
}

function verifySessionToken(token) {
  if (!token || typeof token !== "string") return null;
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = crypto.createHmac("sha256", SESSION_SECRET).update(payload).digest("hex");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!data.u || !data.exp || Date.now() > data.exp) return null;
    return { username: data.u, role: data.r || "" };
  } catch (_) {
    return null;
  }
}

function getTeacherSession(req) {
  const header = req.headers.cookie || "";
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === SESSION_COOKIE) {
      return verifySessionToken(decodeURIComponent(part.slice(eq + 1).trim()));
    }
  }
  return null;
}

function teacherLoginPage(error) {
  return "<!doctype html><html><head><meta charset=\"utf-8\"><title>Teacher Login — Leave Requests</title>" +
    "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">" +
    "<meta name=\"theme-color\" content=\"#4f46e5\">" +
    "<meta name=\"mobile-web-app-capable\" content=\"yes\">" +
    "<meta name=\"apple-mobile-web-app-capable\" content=\"yes\">" +
    "<meta name=\"apple-mobile-web-app-title\" content=\"Teacher Leaves\">" +
    "<link rel=\"manifest\" href=\"/manifest.json\">" +
    "<link rel=\"apple-touch-icon\" href=\"/apple-touch-icon.png\">" +
    "<style>body{font-family:sans-serif;margin:24px;background:#eef2ff}" +
    ".card{max-width:380px;margin:40px auto;background:#fff;border-radius:16px;padding:24px;box-shadow:0 8px 26px rgba(79,70,229,.15)}" +
    "h1{color:#3730a3;font-size:22px}label{display:block;font-weight:700;margin:14px 0 6px}" +
    "input{width:100%;padding:12px;border:1px solid #cbd5e1;border-radius:12px;box-sizing:border-box;font-size:16px}" +
    "button{width:100%;margin-top:18px;padding:14px;border:0;border-radius:999px;background:linear-gradient(135deg,#4f46e5,#7c3aed);color:#fff;font-weight:700;font-size:16px;cursor:pointer}" +
    ".err{color:#b91c1c;font-weight:700}</style>" +
    "</head><body><div class=\"card\"><h1>Teacher Login</h1>" +
    "<p>Student leave requests paaka, Madha app username + password la login pannunga.</p>" +
    (error ? "<p class=\"err\">" + escapeHtml(error) + "</p>" : "") +
    "<form method=\"POST\" action=\"/teacher/login\">" +
    "<label>Username</label><input name=\"username\" autocomplete=\"username\" required>" +
    "<label>Password</label><input name=\"password\" type=\"password\" autocomplete=\"current-password\" required>" +
    "<button type=\"submit\">Login</button></form></div></body></html>";
}

app.post("/teacher/login", async (req, res) => {
  try {
    const username = String((req.body && req.body.username) || "").trim();
    const password = String((req.body && req.body.password) || "").trim();
    if (!username || !password) {
      return res.status(400).send(teacherLoginPage("Username + password rendu venum."));
    }
    const users = await fetchCollection("users");
    const user = users.find((u) =>
      u.username === username &&
      u.password === password &&
      TEACHER_ROLES.includes(String(u.role || "").toLowerCase()));
    if (!user) {
      return res.status(401).send(teacherLoginPage("Wrong username or password."));
    }
    const token = makeSessionToken(user.username, user.role);
    res.setHeader("Set-Cookie", SESSION_COOKIE + "=" + encodeURIComponent(token) +
      "; HttpOnly; Path=/; SameSite=Lax; Max-Age=" + Math.floor(SESSION_MAX_AGE_MS / 1000));
    return res.redirect(303, "/teacher/leaves");
  } catch (err) {
    console.error("[teacher/login] Failed:", err.message);
    return res.status(500).send(teacherLoginPage("Login error — konja neram kalichu try pannunga."));
  }
});

app.post("/teacher/logout", (req, res) => {
  res.setHeader("Set-Cookie", SESSION_COOKIE + "=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0");
  return res.redirect(303, "/teacher/leaves");
});

app.get("/health", (req, res) => {
  res.json({ ok: true, mode, attendanceRecordsSeen });
});

// PWA install support (iOS "Add to Home Screen" + Android install prompt):
// the teacher page is a plain web page, so these routes + the <link>/<meta>
// tags in /teacher/leaves make it installable as an app icon on a phone
// without the App Store / Play Store. Icons are embedded as base64 below
// (small indigo checkmark PNGs) so the server stays a single file.
const ICON_APPLE_TOUCH = "iVBORw0KGgoAAAANSUhEUgAAALQAAAC0CAIAAACyr5FlAAAEB0lEQVR4nO3dzW3bQBRF4euUkYKcZVJqtinIqSMLAYFg8tKkyHk/w/M14IHeCTVDEczbz/cPAWu+ZS8AdREHLOKARRywiAMWccAiDljEAYs4YBEHLOKARRywiAMWccAiDljEAYs4YBEHLOKARRywiAMWccAiDljEAYs4YBEHLOKARRywiAMWccAiDljEAYs4YBEHLOKARRywiAMWccAiDljEAYs4YBEHLOKARRywiAMWccAiDljEAYs46vr953vuAoijqEcZuX0QR0XPTST28cb/8VaNq+HXj7/BK+HK0Ub8JYQ4atkuILgP4ihkz+wj+yCOKvZPPawP4ijh6Lxj+uC0ku/MpIceYbhyJDt5DRh6CSGOTJeMdlwfxNHeuG8W4khzyb949hwTql+GiCNF+m/xOxFHtKvKCPgdjjhCNSpDxBGpVxkijjDtyhBx9BL8vA9xRGhxcF0ijuGaliHiGK3LLY1VxDFQx03oM+IYpXsZIo5BJihDxDHCHGWIOMpKL0PEcbm+B9cl4rjSTGWIOC7U+pbGKuK4xjSb0GfEcYEpyxBxnDdrGSKOkyYuQ8RRQc0yRBxnTHZwXSKOF01fhojjNfPd0lhFHIfNvQl9RhzH3KcM1YmjxYX6VmWoSBwV3tb7pbuVoQpxFHlbb4xGZSg9jmUNNfu4w8F1KTMO94lX6+OeZSgxjlKv6t1QZyXxcuKo9qre0WvoeNlQShwFX9U79K83LUPxcdR8Ve+4v9u3DAXH8donHt8HZTzExXHmE6+w/ziqexkKi+P8dMP6uO3BdSkijqvmGtAHZTyLiOPCD2toHx2/vIYK+lqp3web0KW4DWnlPihjVehRtmYflOFE3wSr1gdlbEi4fV6tj/OmLENZP7wV6YOD67a0n+zT+6CML2U+7JPYR5Hvo+KSHxNM6YNN6E75DxgH90EZ++XHocA+KOOQEnEopA/KOKpKHCpwftnjPmWoVBwa2QcH1xfUikNj+qCM17z9fP/IXsOKgvchbhhHuSvHQ7VJVFtPjKJxqNI86qwkWN04VGMqFdaQpXQcyp7NnctQ/TiUN6Gbl6EWcShjTpShLnEodlqU8dAmDjGzcJ3iUEgfJPhfszg0eHiU8axfHBo2Qsr4pGUcGjBIyljqGocuHSdlrGochy4aKmU4vePQ6dFSxob2cYgBDzNDHHq1D6raNkkcOj5pyvjSPHHoyLwpY4+iz5CetPEIKlnsN2ccD58SIYujZo4DJ02158C1iAMWccAiDljEAYs4YBEHLOKARRywiAMWccAiDljEAYs4YBEHLOKARRywiAMWccAiDljEAYs4YBEHLOKARRywiAMWccAiDljEAYs4YBEHLOKARRywiAMWccAiDljEAesfLSxb2XUKYPwAAAAASUVORK5CYII=";
const ICON_192 = "iVBORw0KGgoAAAANSUhEUgAAAMAAAADACAIAAADdvvtQAAAETElEQVR4nO3d0W0bMRBF0XHKcEHOp1Oqf12QU0c+EghG1lrv6pGcN7P3NCBCcy2RXgF8en35COBRP7IXgNoICBICgoSAICEgSAgIEgKChIAgISBICAgSAoKEgCAhIEgICBICgoSAICEgSAgIEgKChIAgISBICAgSAoKEgCAhIEgICBICgoSAICEgSAgIEgKChIAgISBICAgSAoKEgCAhIEgICBICgoSAICEgSAgIEgKChIAgISBICAgSAoKEgCAhIEgICBICKunt/Tl7Cf8QUD1/6zFpiICK+dyNQ0MEVMm2mPSGCKi8t/fnxIwIqIz9SrIaIqAajvSR0hABFXC8jPUNEZC7s00sboiArD1Ww8qGnl5fPpa9GE7RO/j18/eQlezgE6izBR9FBGRq1OxnN0RAjgZOffa3GAHZKVRPEJCbWvUEAVlJfzL6AAJyMbaeNR8/QUAtLasnCMhEua3PDQHlq1tPEFC60vUEAeWqXk8QUKKKh/YtAspR9NC+RUDlJdYTBJSiwdbnhoBW61RPENBizeoJAlqpXz1BQMv0OLRvEdAKbQ7tWwRUjFU9QUALtNz63BDQXL3rCQKaqn09QUDzXKGeIKBJuh7atwhovMaH9i0CsmZeTxDQcBfZ+twQ0EhXqycIaKAL1hMENMo16wkCGuI6h/YtAlJd6tC+ZRdQrb/mi9cTbgFZ3UOzWMV6wiogt3tovnXZjfNnLgEZ3kOzj3r+sgjo3jBsG6Kem/yAPC+h2WG4pETJAdleQnMPx67/ZAbkfAnNl6hnKy0g80toZutRT2QF5H8JzdRXb1NPpASkTCKrIeq5Z3VA+iTWN0Q9O5YGVOUGmkmv1a+eWBzQwHdwTUPNdu4zrP4KK9QQh/YjEjbRhRoapWs9kXWM92+Irc9Baf9IdG6Ieo7LfJTh2RD1nJL8MNWtIeo5K//nHD5vdJUtuZX8gGJcQz4PSXz+KmazCCg8GhrlOvWET0CR2hBbn4cZBRRJDVGPwiugWN4Q9YjsAoqFDVGPzjGgWNKQw3a7AdOAYnJDHNpH8Q0oipztr1xPmAcUcxpi6zOQe0AxuiHqGatAQANRz3A1AnKbltt6EtUIKJiZqzIBhU1DJsswUSmgMBhe+gLcFAsoUkdIPVv1AoqkQVLPl0oGFMvHST33VA0oFg6VenYUDigYrYHaAcX8hmh0X/mAYuaMqedbHQKKOZOmniOaBBSj5009B/UJKMZNnXqOaxVQjJg99ZzSLaCggLUaBhRCQ8R3Vs+A4qEUqOcBbQOKk0FQz2OeXl8+stcw17e/gyYdRf+AbrYlkY7uQgFhhs57ICxAQJAQECQEBAkBQUJAkBAQJAQECQFBQkCQEBAkBAQJAUFCQJAQECQEBAkBQUJAkBAQJAQECQFBQkCQEBAkBAQJAUFCQJAQECQEBAkBQUJAkBAQJAQECQFBQkCQEBAkBAQJAUFCQJAQECQEBMkf3/RvjnUtCUUAAAAASUVORK5CYII=";
const ICON_512 = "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";
app.get("/manifest.json", (req, res) => {
  res.json({
    name: "Teacher Leaves",
    short_name: "Leaves",
    description: "Approve student leave requests — Madha Arts and Science College",
    start_url: "/teacher/leaves",
    display: "standalone",
    background_color: "#ffffff",
    theme_color: "#4f46e5",
    icons: [
      { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
  });
});
app.get("/apple-touch-icon.png", (req, res) => {
  res.type("png").send(Buffer.from(ICON_APPLE_TOUCH, "base64"));
});
app.get("/icon-192.png", (req, res) => {
  res.type("png").send(Buffer.from(ICON_192, "base64"));
});
app.get("/icon-512.png", (req, res) => {
  res.type("png").send(Buffer.from(ICON_512, "base64"));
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
// Login required (2026-12-17 security fix): teachers sign in with their
// Madha app username/password (POST /teacher/login); without a valid
// session this route shows the login page instead of the requests.
app.get("/teacher/leaves", async (req, res) => {
  const session = getTeacherSession(req);
  if (!session) return res.send(teacherLoginPage(""));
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
      "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">" +
      "<meta name=\"theme-color\" content=\"#4f46e5\">" +
      "<meta name=\"mobile-web-app-capable\" content=\"yes\">" +
      "<meta name=\"apple-mobile-web-app-capable\" content=\"yes\">" +
      "<meta name=\"apple-mobile-web-app-title\" content=\"Teacher Leaves\">" +
      "<link rel=\"manifest\" href=\"/manifest.json\">" +
      "<link rel=\"apple-touch-icon\" href=\"/apple-touch-icon.png\">" +
      "<style>body{font-family:sans-serif;margin:24px}table{border-collapse:collapse;width:100%}th,td{border:1px solid #ccc;padding:8px;text-align:left}th{background:#eee}</style>" +
      "</head><body><h1>Leave Requests</h1>" +
      "<p>Logged in as <b>" + escapeHtml(session.username) + "</b> " +
      "<form method=\"POST\" action=\"/teacher/logout\" style=\"display:inline\">" +
      "<button type=\"submit\">Logout</button></form></p>" +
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
// Login required (2026-12-17 security fix): without a valid teacher
// session nothing is decided. decidedBy records the logged-in username.
app.post("/leave/:id/decision", async (req, res) => {
  const session = getTeacherSession(req);
  if (!session) {
    if (req.is("application/x-www-form-urlencoded") || req.is("multipart/form-data")) {
      return res.redirect(303, "/teacher/leaves");
    }
    return res.status(401).json({ ok: false, error: "Teacher login required" });
  }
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
      decidedBy: session.username,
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
