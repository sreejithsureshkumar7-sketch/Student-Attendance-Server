// Attendance / teacher-leaves server for MASC (Madha Arts and Science College).
// Firebase project college-attendance-syste-62e89.
//
// SECURITY (Phase 2, 2026-12-17): teachers log in with real Firebase
// Authentication (<username>@madha.local, same accounts as the Madha app).
// The role is checked in userProfiles/{uid}. Every Firestore REST call this
// server makes carries the logged-in teacher's Bearer ID token, so it keeps
// working after Firestore rules are locked to authenticated users -- and
// nothing here reads or writes Firestore without a login. ID/refresh tokens
// live only in server memory keyed by a random session id; the cookie holds
// just an HMAC-signed session id. Tokens are refreshed via the securetoken
// API when they expire; logout (or a restart) clears the server session.
//
// Endpoint locks:
//  - GET /teacher/leaves, POST /leave/:id/decision: teacher session required.
//  - GET /attendance/:regNo: teacher session required (was public student data).
//  - POST /leave and POST /set-dob: DISABLED (410). Verified 2026-12-17 the
//    current student app never calls this server -- it uses Firestore
//    directly under the student's own Auth login. Unauthenticated writes
//    must not exist, so these legacy routes are gone, not just gated.
//  - POST /register-token: requires a valid Firebase ID token whose student
//    email matches the regNo being registered.
//  - Attendance poller / FCM: DISABLED. The server has no Firebase identity
//    of its own (the service account has no Firestore/FCM IAM permission --
//    verified 2026-12-03, 7 PERMISSION_DENIED), so polling Firestore would
//    need unauthenticated reads. It logs once and skips; /health stays OK.
//    Re-enable only with a properly permissioned service account.
//
// The Firebase apiKey below is public web config (same as in the apps); it
// identifies the project, it is not a secret and grants no data access by
// itself -- Auth + Firestore rules decide access. FIREBASE_API_KEY env wins.

"use strict";

const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = parseInt(process.env.PORT || "3000", 10);
const SERVICE_ACCOUNT_PATH = process.env.FIREBASE_SERVICE_ACCOUNT_PATH ||
  path.join(__dirname, "service-account.json");

const PROJECT = "college-attendance-syste-62e89";
const FIRESTORE_BASE =
  "https://firestore.googleapis.com/v1/projects/" + PROJECT +
  "/databases/(default)/documents";
const FIREBASE_API_KEY = process.env.FIREBASE_API_KEY || "AIzaSyBquQHabdQyG-rytLwx6vZLhv1ZWd2o2hU";

const TOKENS_FILE = path.join(__dirname, "tokens.json");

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
  console.log("[server] Poller/FCM disabled (no server Firebase identity); teacher leaves use teacher login.");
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

let attendanceRecordsSeen = 0; // poller disabled; kept for /health shape

// ---------------------------------------------------------------------------
// Firestore REST helpers (ALWAYS with a logged-in user's Bearer token)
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

function authHeaders(idToken, extra) {
  return Object.assign({ Authorization: "Bearer " + idToken }, extra || {});
}

async function fetchCollection(name, idToken) {
  const all = [];
  let pageToken = "";
  do {
    let url = FIRESTORE_BASE + "/" + name + "?pageSize=300";
    if (pageToken) url += "&pageToken=" + encodeURIComponent(pageToken);
    const res = await fetch(url, { headers: authHeaders(idToken) });
    if (!res.ok) throw new Error("Firestore read failed for " + name + ": HTTP " + res.status);
    const data = await res.json();
    for (const doc of data.documents || []) all.push(docToObject(doc));
    pageToken = data.nextPageToken || "";
  } while (pageToken);
  return all;
}

// ---------------------------------------------------------------------------
// Firestore REST helpers (writes, teacher Bearer token)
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

async function restPatchDoc(collection, id, obj, idToken) {
  const mask = Object.keys(obj).map((k) => "updateMask.fieldPaths=" + encodeURIComponent(k)).join("&");
  const res = await fetch(
    FIRESTORE_BASE + "/" + collection + "/" + encodeURIComponent(id) + "?" + mask,
    {
      method: "PATCH",
      headers: authHeaders(idToken, { "Content-Type": "application/json" }),
      body: JSON.stringify({ fields: toFirestoreFields(obj) }),
    }
  );
  if (!res.ok) throw new Error("Firestore update failed for " + collection + "/" + id + ": HTTP " + res.status + " " + (await res.text()).slice(0, 200));
}

async function restGetDoc(collection, id, idToken) {
  const res = await fetch(FIRESTORE_BASE + "/" + collection + "/" + encodeURIComponent(id), { headers: authHeaders(idToken) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error("Firestore read failed for " + collection + "/" + id + ": HTTP " + res.status);
  return docToObject(await res.json());
}

function normReg(v) {
  return String(v == null ? "" : v).replace(/[^0-9]/g, "");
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
// Poller / FCM pushes: DISABLED (Phase 2 security, 2026-12-17)
// The server has no Firebase identity of its own and the service account
// has no Firestore/FCM IAM permission, so polling would require
// unauthenticated Firestore reads. Log once, skip, keep /health OK.
// Re-enable only with a properly permissioned service account.
// ---------------------------------------------------------------------------
function pollOnce() {
  console.log("[poll] Disabled: server has no Firebase identity (FCM IAM not granted); skipping Firestore polling. Teacher leaves still work with teacher login.");
}

// ---------------------------------------------------------------------------
// Express app
// ---------------------------------------------------------------------------
const app = express();
app.use(express.json({ limit: "2mb" })); // /mirror batches: full attendance save
app.use(express.urlencoded({ extended: true })); // teacher-page Accept/Reject forms

// ---------------------------------------------------------------------------
// Teacher-page login — real Firebase Authentication (Phase 2, 2026-12-17)
// Same accounts as the Madha app: <username>@madha.local ("admin" is an
// alias for "adminmasc"), role from userProfiles/{uid}. No plain passwords
// are read anywhere. The cookie is an HMAC-signed random session id only;
// the teacher's ID + refresh tokens stay in server memory (teacherSessions)
// and are refreshed via the securetoken API when the ID token expires.
// A restart/redeploy clears sessions, so teachers simply log in again.
// ---------------------------------------------------------------------------
const SESSION_SECRET = crypto.randomBytes(32);
const SESSION_COOKIE = "teacher_session";
const SESSION_MAX_AGE_MS = 12 * 60 * 60 * 1000; // 12 hours
const TEACHER_ROLES = ["admin", "hod", "staff", "cr", "incharge"];
const teacherSessions = new Map(); // sid -> {username, role, uid, idToken, refreshToken, tokenExpiresAt}

function makeSessionToken(sid) {
  const payload = Buffer.from(JSON.stringify({
    sid, exp: Date.now() + SESSION_MAX_AGE_MS,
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
    if (!data.sid || !data.exp || Date.now() > data.exp) return null;
    return data.sid;
  } catch (_) {
    return null;
  }
}

function sessionIdFromRequest(req) {
  const header = req.headers.cookie || "";
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === SESSION_COOKIE) {
      try { return verifySessionToken(decodeURIComponent(part.slice(eq + 1).trim())); }
      catch (_) { return null; }
    }
  }
  return null;
}

function getTeacherSession(req) {
  const sid = sessionIdFromRequest(req);
  if (!sid) return null;
  const sess = teacherSessions.get(sid);
  return sess ? Object.assign({ sid }, sess) : null;
}

function sessionCookie(req, value, maxAgeSeconds) {
  const https = req.secure || String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim() === "https";
  return SESSION_COOKIE + "=" + value + "; HttpOnly; Path=/; SameSite=Lax; Max-Age=" + maxAgeSeconds + (https ? "; Secure" : "");
}

// Return a valid ID token for the session, refreshing it if it is expired
// (or within a minute of expiring). Null if the refresh fails (log in again).
async function freshIdToken(session) {
  const sess = teacherSessions.get(session.sid);
  if (!sess) return null;
  if (Date.now() < sess.tokenExpiresAt - 60 * 1000) return sess.idToken;
  try {
    const res = await fetch("https://securetoken.googleapis.com/v1/token?key=" + encodeURIComponent(FIREBASE_API_KEY), {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: sess.refreshToken }),
    });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    sess.idToken = data.id_token;
    if (data.refresh_token) sess.refreshToken = data.refresh_token;
    sess.tokenExpiresAt = Date.now() + (parseInt(data.expires_in, 10) || 3600) * 1000;
    return sess.idToken;
  } catch (err) {
    console.error("[auth] Token refresh failed:", err.message);
    teacherSessions.delete(session.sid);
    return null;
  }
}

// Verify a Firebase ID token sent by a client; returns {uid, email} or null.
async function verifyFirebaseIdToken(idToken) {
  if (!idToken) return null;
  try {
    const res = await fetch("https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" + encodeURIComponent(FIREBASE_API_KEY), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idToken }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const u = (data.users || [])[0];
    return u ? { uid: u.localId, email: String(u.email || "").toLowerCase() } : null;
  } catch (_) { return null; }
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
    let username = String((req.body && req.body.username) || "").trim().toLowerCase();
    if (username === "admin") username = "adminmasc";
    const password = String((req.body && req.body.password) || "").trim();
    if (!username || !password) {
      return res.status(400).send(teacherLoginPage("Username + password rendu venum."));
    }
    if (!/^[a-z0-9._-]+$/.test(username)) {
      return res.status(401).send(teacherLoginPage("Wrong username or password."));
    }
    const authRes = await fetch("https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=" + encodeURIComponent(FIREBASE_API_KEY), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: username + "@madha.local", password, returnSecureToken: true }),
    });
    if (!authRes.ok) {
      // Wrong password / unknown user / disabled: same plain message, no detail leak.
      if (authRes.status === 400) return res.status(401).send(teacherLoginPage("Wrong username or password."));
      throw new Error("Auth HTTP " + authRes.status);
    }
    const auth = await authRes.json();
    const profile = await restGetDoc("userProfiles", auth.localId, auth.idToken);
    const role = String((profile && profile.role) || "").toLowerCase();
    if (!profile || !TEACHER_ROLES.includes(role)) {
      return res.status(403).send(teacherLoginPage("Indha login ku teacher access illa. Admin kitta sollunga."));
    }
    const sid = crypto.randomBytes(32).toString("base64url");
    teacherSessions.set(sid, {
      username: profile.username || username,
      role,
      uid: auth.localId,
      idToken: auth.idToken,
      refreshToken: auth.refreshToken,
      tokenExpiresAt: Date.now() + (parseInt(auth.expiresIn, 10) || 3600) * 1000,
    });
    res.setHeader("Set-Cookie", sessionCookie(req, encodeURIComponent(makeSessionToken(sid)), Math.floor(SESSION_MAX_AGE_MS / 1000)));
    return res.redirect(303, "/teacher/leaves");
  } catch (err) {
    console.error("[teacher/login] Failed:", err.message);
    return res.status(500).send(teacherLoginPage("Login error — konja neram kalichu try pannunga."));
  }
});

app.post("/teacher/logout", (req, res) => {
  const sid = sessionIdFromRequest(req);
  if (sid) teacherSessions.delete(sid); // tokens gone from server memory too
  res.setHeader("Set-Cookie", sessionCookie(req, "", 0));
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
const ICON_512 = "iVBORw0KGgoAAAANSUhEUgAAAgAAAAIACAIAAAB7GkOtAAAOZklEQVR4nO3cyZEc5wGE0YHMoEHQETKVVxoE2aEDFCA4mKW7ln/JfO+soGrNrxpg8Mu3r99fAOjzr9kHAMAcAgBQSgAASgkAQCkBACglAAClBACglAAAlBIAgFICAFBKAABKCQBAKQEAKCUAAKUEAKCUAACUEgCAUgIAUEoAAEoJAEApAQAoJQAApQQAoJQAAJQSAIBSAgBQSgAASgkAQCkBACglAAClBACglAAAlBIAgFICAFBKAABKCQBAKQEAKCUAAKUEAKCUAACUEgCAUgIAUEoAAEoJAEApAQAoJQAApQQAoJQAAJQSAIBSAgBQSgAASgkAQCkBACglAAClBACglAAAlBIAgFICAFBKAABKCQBAKQEAKCUAAKUEAKCUAACUEgCAUgIAUEoAAEoJAEApAQAoJQAApQQAoJQAAJQSAIBSAgBQSgAASgkAQCkBACglAAClBACglAAAlBIAgFICAFBKAABKCQBAKQEAKCUAAKUEAKCUAACUEgCAUgIAUEoAAEoJAEApAQAoJQAApQQAoJQAAJQSAIBSAgBQSgAASgkAQCkBACglAAClBACglAAAlBIAgFICAFBKAABKCQBAKQEAKCUAAKUEAKCUAACUEgCAUgIAUEoAAEoJAEApAQAoJQAApQQAoJQAAJQSAIBSAgBQSgAASgkAQCkBACglAAClBACglAAAlBIAgFICAFBKAABKCQBAKQEAKCUAAKUEAKCUAACUEgBgIX/+9cfsQygiAMAqfqy/BgwjAMASft19DRjjy7ev32cfA9DuvcX/z7//O/hIqvgFAKzLT4FbCQAw2ccrrwH3EQBgpkf2XQNuIgDANI8vuwbcQQCAOZ7ddA24nH8LCJjgzJr7V4Ou4hcAMNrJb3k/Ba4iAMB+NOASAgAMddV2a8B5AgCMc+1qa8BJ/hIYGOS+vfbXwsf4BQCMcOvXup8CxwgAcLsBA60BBwgAcK9h06wBzxIA4EaDR1kDniIAQJQ///pDBh4kAMBdJg6xBjxCAIBbTJ/g6QewPgEArrfI+C5yGMsSAOBiS83uUgezGgEArrTg4C54SIvwn4IALrP41PovRrziFwDQYvE+jScAwDW2mNctDnIYAQAusNGwbnSodxMA4KztJnW7A76JvwQGTtl6TMv/WtgvAOC4rdf/Zf/jP0kAgIMy1jPjLI4RAKBa858CCQBwRMaHc/P6vwgAcID1zyAAwHMy1p8XAQCeErP+Pv9fBAB4nPUPIwDAQ6x/HgEAilj/XwkA8LmMz3/r/4oAAJ+w/qkEAPhIxvrzJgEA3hWz/j7/3yQAwNusfzwBAN5g/RsIAPCa9S8hAEAm6/8pAQD+IePz3/o/QgCAv1n/KgIA/F/G+vM4AQBeXoLW3+f/4wQAsP6lBADaWf9aAgAksP4HCABUy/j8t/7HCAD0sv7lBABKZaw/ZwgANIpZf5//ZwgA1LH+/CAA0MX685MAAPux/pcQACiS8flv/a8iANDC+vOKAECFjPXnWgIA+WLW3+f/tQQAwll/3iMAkMz68wEBAFZn/W8iABAr4/Pf+t9HACCT9edTAgCBMtafuwkApIlZf5//dxMAiGL9eZwAQA7rz1MEAEJYf54lAMBCrP9IAgAJMj7/rf9gAgDbs/4cIwCwt4z1ZwoBgI3FrL/P/ykEAHZl/TlJAGBL1p/zBACYxvrPJQCwn4zPf+s/nQDAZqw/VxEA2EnG+rMIAYBtxKy/z/9FCADswfpzOQGADVh/7iAAwCDWfzUCAKvL+Py3/gsSAFia9ec+AgDrylh/liUAsKiY9ff5vywBgBVZfwYQAFiO9WcMAQBuYf3XJwCwlozPf+u/BQGAhVh/RhIAWEXG+rMRAYAlxKy/z/+NCADMZ/2ZQgBgMuvPLAIAM1l/JhIA4CzrvykBgGkyPv+t/74EAOaw/kwnADBBxvqzOwGA0WLW3+f/7gQAhrL+rEMAYBzrz1IEAHiO9Y8hADBIxue/9U8iADCC9WdBAgC3y1h/8ggA3Ctm/X3+5xEAuJH1Z2UCAHex/ixOAICPWP9gArCEmE9Ffsq4p9Y/mwDM92MpMvaCHzLupvWPJwCT/boUGauB+8guBGCm35fCduwu5g76/G8gANO8txQxC1Io5t5Z/xICMMfHSxGzI1Vi7pr17yEAEzyyFDFrUiLmfln/KgIw2uNLEbMp7ML6txGAoZ7ddA3YQsZtsv6FBGCcYzORMS7B3CD2JQCDnJkJE7OsmFvj87+TAIxwfiZihiZJzE2x/rUE4HZXzUTM3GSIuR3Wv5kA3OvamYgZnd3F3AjrX04AbnTHTMRMD9NZfwTgLvcttQbMlXH9rT8vAnCTuzciY4N2lHHlrT8/CMD1xmxExhLtxTUnjABcbORG2KORYq62z39+EoArjd+ImFVaXMx1tv78SgAuM2sjYrZpWTFX2PrzigBcY+5GxCwU97H+/E4ALrDC/q5wDJEyLqz1500CcNY6A7HOkcTIuKTWn/cIwCmrDcRqx7M1F5N4AnDcmgOx5lFtJ+Yy+vznAwJw0MoDsfKxbSHmAlp/PiYAR6w/EOsf4bJiLp3151MC8LRdBmKX4+QO1p9HCMBz9lrVvY52BRlXzPrzIAF4wo7rsOMxz5Jxraw/jxOAR+27Dvse+UiuEoUE4CG7r8Pux3+3mOvj85+nCMDnMtYh4yzuEHNlrD/PEoBPxKzDS9a5XCXmmlh/DhCAj8Ssw095Z3RGzNWw/hwjAO+KWYdXUs+rlvXnMAF4V/B7pQEvKRch+CllAAH4SPDblTF/h2WcfvDzyRgC8IngdyxjBA+oPXF4RQA+pwFJYk45+LFkGAF4SPDLFjOIj4g52eAHkpEE4FHBr1zMLH4s5jSDH0UGE4AnBL94MeMYL/ghZDwBeE7w65fdgIyzC378mEIAnhb8Emas5O8yziv4wWMWATgi+FXM2Mpf5Z0RXEUADtKALcScS/DzxkQCcFzwO5mxmxln8RL9pDGXAJwS/Gbuvp67H/9Pwc8Y0wnAWcHvZ8yG7iv46WIFAnCB4Ld00wZsetivBD9XLOLLt6/fZx9DiIzRec9GY5RxIza64OzLL4DLZL+xu6zqLscJKxCAK2nAXOsf4YOyHyTWIQAXy351V17YlY/tKdmPEEsRgOtlv8Br7uyaR3VA9sPDagTgFtmvcczarib7sWFBAnCX7Jd5qQYsdTCHZT8wrEkAbpT9Si8yu4scxknZjwrLEoB7Zb/Y08d3+gHA1gTgdhqQ9399rewnhJUJwAjZb/iUIbb+cJ4ADJL9ng+eY+sPlxCAcbLf9mGjbP3hKgIwVPY7HzPNA2Q/CexCAEbLfvPvbkBGY7KfATYiABNkv//3bbT1h2sJwBzZK3DHUmesPyxFAKbRgFn/tImybzrbEYCZsufgqtW2/nATAZgsexTOb7f1h/sIwHzZ0xCz4Gdk32L2JQBLyB6Iww3IiEf2zWVrArCK7Jk4MOXWH+4mAAvJHounBj1j/WFxArAWDXj8f7a+7LtJAAFYTvZqfDru1h+GEYAVZW/HBxNv/WEkAVhU9oLEDP2bsu8dSQRgXdk78nsDMqqQfdcIIwBLy16TXxff+sN4ArC67E35sfsZ6w/b+fLt6/fZx8DnTOT6slNNJL8A9mBcFucGsSMB2IaJWZZbw6YEYCeGZkFuCvvydwBb8lcCi7D+bM0vgC3ZnRW4C+xOAHZlfYCTBGBjGjCRi08AAdibGZrCZSeDAGzPGA3mghNDABKYpGFcapIIQAjDNICLTBgByGGebuXykkcAohipm7iwRBKANKYKeJAABNKAa7mepBKATDbrKq4kwQQgluU6zzUkmwAks19nuHrEE4BwVuwY140GApDPlj3LFaOEAFSwaMDvBKCFBjzIhaKHABQxbZ9yiagiAF0M3AdcHNoIQB0z9yaXhUIC0MjYveKC0EkASpm8n1wKaglAL8MH5QSgmga4AjQTgHbNC9h87vAiALy07mDnWcOvBICXl741bDtfeJMA8H89m9hzpvAxAeBvDcvYcI7wIAHgH+wj9BAAXgtuQPCpwQECwBsihzLypOAMAeBtYXMZdjpwCQHgXTGjGXMicC0B4CMB0xlwCnATAeATWw/o1gcPdxMAPrfpjG562DCMAPAQYwp5BIBH7dWAvY4WphAAnrDLqu5ynDCXAPCc9bd1/SOERQgAT1t5YVc+NliNAHDEmju75lHBsgSAg1Zb29WOB9YnABxnc2FrAsApizRgkcOAvQgAZ00f3+kHAJsSAC4wcYKtPxwmAFxjyhBbfzhDALjM4Dm2/nCSAHClYaNs/eG8L9++fp99DAT6868/bvonm364il8A3OKmmbb+cCEB4C6Xj7X1h2v5IyBud/6Pg0w/3EEAGOfZEth9uJUAMMHHJbD7MIYAAJTyl8AApQQAoJQAAJQSAIBSAgBQSgAASgkAQCkBACglAAClBACglAAAlBIAgFICAFBKAABKCQBAKQEAKCUAAKUEAKCUAACUEgCAUgIAUEoAAEoJAEApAQAoJQAApQQAoJQAAJQSAIBSAgBQSgAASgkAQCkBACglAAClBACglAAAlBIAgFICAFBKAABKCQBAKQEAKCUAAKUEAKCUAACUEgCAUgIAUEoAAEoJAEApAQAoJQAApQQAoJQAAJQSAIBSAgBQSgAASgkAQCkBACglAAClBACglAAAlBIAgFICAFBKAABKCQBAKQEAKCUAAKUEAKCUAACUEgCAUgIAUEoAAEoJAEApAQAoJQAApQQAoJQAAJQSAIBSAgBQSgAASgkAQCkBACglAAClBACglAAAlBIAgFICAFBKAABKCQBAKQEAKCUAAKUEAKCUAACUEgCAUgIAUEoAAEoJAEApAQAoJQAApQQAoJQAAJQSAIBSAgBQSgAASgkAQCkBACglAAClBACglAAAlPofOJXZAqazir8AAAAASUVORK5CYII=";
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

// Requires the student's own Firebase ID token (Authorization: Bearer ...);
// the token's email must be <regNo>@student.madha.local, so nobody can
// register (or overwrite) another student's push token.
app.post("/register-token", async (req, res) => {
  const regNo = normReg(req.body && req.body.regNo);
  const fcmToken = String((req.body && req.body.fcmToken) || "").trim();
  if (!regNo) return res.status(400).json({ ok: false, error: "regNo is required" });
  if (!fcmToken || fcmToken.length > 4096) return res.status(400).json({ ok: false, error: "valid fcmToken is required" });
  const bearer = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const user = await verifyFirebaseIdToken(bearer);
  if (!user) return res.status(401).json({ ok: false, error: "Login required" });
  if (user.email !== regNo + "@student.madha.local") {
    return res.status(403).json({ ok: false, error: "Token does not belong to this Register Number" });
  }
  const tokens = readJson(TOKENS_FILE, {});
  tokens[regNo] = fcmToken; // one token per regNo; re-register replaces it
  writeJson(TOKENS_FILE, tokens);
  res.json({ ok: true, regNo, mode });
});

// Teacher login required: this returns a student's record + attendance,
// so it must never be public. Reads run with the teacher's Bearer token.
app.get("/attendance/:regNo", async (req, res) => {
  const session = getTeacherSession(req);
  const idToken = session ? await freshIdToken(session) : null;
  if (!idToken) return res.status(401).json({ ok: false, error: "Teacher login required" });
  try {
    const wanted = normReg(req.params.regNo);
    const students = await fetchCollection("students", idToken);
    const student = students.find((s) => normReg(s.regNo) === wanted);
    if (!student) {
      return res.status(404).json({ ok: false, error: "No student with this Register Number" });
    }
    const attendance = await fetchCollection("attendance", idToken);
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

// Legacy unauthenticated writes, DISABLED (Phase 2, 2026-12-17).
// Verified the current student app never calls this server: students apply
// leave in Firestore directly under their own Auth login, and DOB is set by
// staff in the Madha app. Keeping phone-gated / open write routes would be
// a hole once rules are locked, so both answer 410 Gone and write nothing.
app.post("/set-dob", (req, res) => {
  res.status(410).json({ ok: false, error: "Disabled: date of birth is set by staff in the Madha app." });
});
app.post("/leave", (req, res) => {
  res.status(410).json({ ok: false, error: "Disabled: apply leave in the student app (it writes Firestore directly with your login)." });
});

// GET /teacher/leaves — simple server-rendered page for teachers to review
// leave requests from Firestore `studentLeaveRequests` (the same collection
// the Madha app and the Student-Attendance-Check app use), newest first,
// with Accept / Reject buttons. Reg No comes from `submittedBy` (the
// student's Register Number, as the student app writes it) falling back to
// `roll`. Dates come from fromDate/toDate, falling back to `date` for
// single-day leaves applied in the Madha app. Status is compared
// case-insensitively because the apps store "Pending"/"Accepted"/"Rejected".
// Firebase Auth teacher login required (POST /teacher/login); reads use the
// teacher Bearer token; without a valid
// session this route shows the login page instead of the requests.
app.get("/teacher/leaves", async (req, res) => {
  const session = getTeacherSession(req);
  const idToken = session ? await freshIdToken(session) : null;
  if (!idToken) return res.send(teacherLoginPage(""));
  try {
    const leaves = await fetchCollection("studentLeaveRequests", idToken);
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
// Firebase Auth teacher login required; write uses the teacher Bearer token. Without a valid teacher
// session nothing is decided. decidedBy records the logged-in username.
app.post("/leave/:id/decision", async (req, res) => {
  const session = getTeacherSession(req);
  const idToken = session ? await freshIdToken(session) : null;
  if (!idToken) {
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
    const existing = await restGetDoc("studentLeaveRequests", req.params.id, idToken);
    if (!existing) {
      return res.status(400).json({ ok: false, error: "Unknown leave request id" });
    }
    await restPatchDoc("studentLeaveRequests", req.params.id, {
      status: status === "accepted" ? "Accepted" : "Rejected",
      decidedBy: session.username,
      decidedAt: new Date(),
    }, idToken);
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
// Secure Supabase mirror — POST /mirror (2026-12-17)
//
// Sree's decision: Supabase stays CONNECTED as the write mirror AND locked
// to outsiders. The app no longer talks to Supabase (and holds no Supabase
// key at all). Instead:
//   Madha app (signed-in staff) --Firebase ID token--> this server
//     --service_role key, Render env only--> Supabase
// Supabase RLS denies anon/authenticated completely; only service_role
// (this server) can write, and only after the caller is proven to be a
// Madha staff account (userProfiles/{uid} role check, same as teacher
// login). The service key lives ONLY in process.env.SUPABASE_SERVICE_KEY
// on Render — never in code, chat, or the app. Until that env var is set,
// /mirror answers 503 "mirror not configured" and the app carries on
// normally (Firebase is primary; the mirror is fire-and-forget).
//
// Body: { ops: [ {table, op:"upsert", row:{id,...}} |
//                {table, op:"delete", id} ] }   (max 500 ops)
//   or a single op object. Tables and columns are whitelisted below;
//   passwords are never mirrored (a password field is stripped).
// CORS is permissive-ish because the Android WebView sends Origin "null";
// the Firebase ID token + staff-role check is the real protection.
// ---------------------------------------------------------------------------
const SUPABASE_URL = (process.env.SUPABASE_URL || "https://ixmwgztcfcqrwobvshvn.supabase.co").replace(/\/+$/, "");
const MIRROR_COLUMNS = {
  students: ["id","name","roll","reg_no","department","year","section","phone","parent_phone","dob","created_at"],
  subjects: ["id","name","department","year","semester","created_at"],
  timetable: ["id","staff_username","day_of_week","period","subject","department","year","section","created_at"],
  attendance: ["id","student_id","student_name","roll","reg_no","department","year","section","subject","date","period","status","marked_by","created_at"],
  users: ["id","username","role","department","year","section","created_at"], // NO password, ever
  leave_requests: ["id","staff_username","staff_name","from_date","to_date","reason","status","decided_by","decided_at","created_at"],
  student_leave_requests: ["id","student_id","student_name","roll","department","year","section","date","from_date","to_date","reason","status","decided_by","decided_at","submitted_by","created_at"],
  notifications: ["id","to_username","type","title","message","related_id","read","created_at"],
};
const MIRROR_ID_RE = /^[A-Za-z0-9_-]{1,200}$/;
const MIRROR_MAX_OPS = 500;            // a full attendance save is ~300 rows
const mirrorAuthCache = new Map();     // token hash -> {uid, role, until}
const mirrorRate = new Map();          // uid -> {windowStart, ops}
let mirrorNotConfiguredLogged = false;

function mirrorCors(req, res) {
  const origin = req.headers.origin || "";
  const allowed = [
    "https://sreejithsureshkumar7-sketch.github.io",
    "https://mascerp.vercel.app",
  ];
  // Android WebView bundled assets send Origin "null" (or none).
  if (allowed.includes(origin) || origin === "null" || origin === "" || origin.startsWith("file://")) {
    res.set("Access-Control-Allow-Origin", origin || "*");
  }
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
  res.set("Access-Control-Max-Age", "86400");
  res.set("Vary", "Origin");
}

app.options("/mirror", (req, res) => { mirrorCors(req, res); res.status(204).end(); });

// Prove the Bearer token belongs to a Madha staff account. Returns
// {uid, role} or null. Cached 5 minutes per token so a 300-row attendance
// save does not hammer Identity Toolkit / Firestore.
async function verifyStaffToken(idToken) {
  const key = crypto.createHash("sha256").update(idToken).digest("hex");
  const hit = mirrorAuthCache.get(key);
  if (hit && Date.now() < hit.until) return hit.staff;
  const user = await verifyFirebaseIdToken(idToken);
  let staff = null;
  if (user) {
    try {
      const profile = await restGetDoc("userProfiles", user.uid, idToken);
      if (profile && TEACHER_ROLES.includes(profile.role)) {
        staff = { uid: user.uid, role: profile.role };
      }
    } catch (_) { staff = null; }
  }
  if (mirrorAuthCache.size > 500) mirrorAuthCache.clear();
  mirrorAuthCache.set(key, { staff, until: Date.now() + 5 * 60 * 1000 });
  return staff;
}

app.post("/mirror", async (req, res) => {
  mirrorCors(req, res);
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || "");
  if (!m) return res.status(401).json({ ok: false, error: "Login required" });
  const staff = await verifyStaffToken(m[1].trim());
  if (!staff) return res.status(401).json({ ok: false, error: "Staff login required" });

  const body = req.body || {};
  const ops = Array.isArray(body.ops) ? body.ops : (body.table ? [body] : null);
  if (!ops || ops.length === 0) return res.status(400).json({ ok: false, error: "ops required" });
  if (ops.length > MIRROR_MAX_OPS) return res.status(400).json({ ok: false, error: "too many ops" });

  // Generous per-staff sanity limit: 5000 mirrored rows / 5 minutes.
  const now = Date.now();
  let rate = mirrorRate.get(staff.uid);
  if (!rate || now - rate.windowStart > 5 * 60 * 1000) { rate = { windowStart: now, ops: 0 }; mirrorRate.set(staff.uid, rate); }
  rate.ops += ops.length;
  if (rate.ops > 5000) return res.status(429).json({ ok: false, error: "mirror rate limit" });

  // Validate everything before writing anything.
  const upserts = new Map(); // "table|key-signature" -> {table, rows}
  const deletes = new Map(); // table -> [ids]
  for (const o of ops) {
    if (!o || !MIRROR_COLUMNS[o.table]) return res.status(400).json({ ok: false, error: "unknown table" });
    if (o.op === "delete") {
      if (!MIRROR_ID_RE.test(String(o.id || ""))) return res.status(400).json({ ok: false, error: "bad id" });
      if (!deletes.has(o.table)) deletes.set(o.table, []);
      deletes.get(o.table).push(String(o.id));
    } else if (o.op === "upsert") {
      if (!o.row || typeof o.row !== "object" || Array.isArray(o.row)) return res.status(400).json({ ok: false, error: "row required" });
      const row = {};
      for (const col of MIRROR_COLUMNS[o.table]) {
        if (o.row[col] === undefined) continue;
        const v = o.row[col];
        if (v !== null && !["string", "number", "boolean"].includes(typeof v)) {
          return res.status(400).json({ ok: false, error: "bad value" });
        }
        if (typeof v === "string" && v.length > 2000) return res.status(400).json({ ok: false, error: "value too long" });
        row[col] = v;
      }
      // Anything not whitelisted (password included) is dropped here.
      if (!MIRROR_ID_RE.test(String(row.id || ""))) return res.status(400).json({ ok: false, error: "bad id" });
      row.id = String(row.id);
      // Group by exact column set so a partial update ({id, read:true})
      // never blanks other columns of a full row in the same batch.
      const sig = o.table + "|" + Object.keys(row).sort().join(",");
      if (!upserts.has(sig)) upserts.set(sig, { table: o.table, rows: [] });
      upserts.get(sig).rows.push(row);
    } else {
      return res.status(400).json({ ok: false, error: "unknown op" });
    }
  }

  const serviceKey = process.env.SUPABASE_SERVICE_KEY;
  if (!serviceKey) {
    if (!mirrorNotConfiguredLogged) {
      mirrorNotConfiguredLogged = true;
      console.log("[mirror] SUPABASE_SERVICE_KEY not set on Render yet; mirror paused, app unaffected.");
    }
    return res.status(503).json({ ok: false, error: "mirror not configured" });
  }

  const sbHeaders = {
    apikey: serviceKey,
    Authorization: "Bearer " + serviceKey,
    "Content-Type": "application/json",
  };
  let written = 0;
  try {
    for (const { table, rows } of upserts.values()) {
      const r = await fetch(SUPABASE_URL + "/rest/v1/" + table + "?on_conflict=id", {
        method: "POST",
        headers: Object.assign({}, sbHeaders, { Prefer: "resolution=merge-duplicates,return=minimal" }),
        body: JSON.stringify(rows),
      });
      if (!r.ok) throw new Error(table + " upsert HTTP " + r.status);
      written += rows.length;
    }
    for (const [table, ids] of deletes.entries()) {
      const r = await fetch(SUPABASE_URL + "/rest/v1/" + table + "?id=in.(" + ids.map(encodeURIComponent).join(",") + ")", {
        method: "DELETE",
        headers: Object.assign({}, sbHeaders, { Prefer: "return=minimal" }),
      });
      if (!r.ok) throw new Error(table + " delete HTTP " + r.status);
      written += ids.length;
    }
  } catch (err) {
    console.error("[mirror] Failed:", err.message); // status only, never data/keys
    return res.status(502).json({ ok: false, error: "mirror write failed" });
  }
  res.json({ ok: true, written });
});

// ---------------------------------------------------------------------------
// Start (poller disabled — see above; pollOnce only logs that once)
// ---------------------------------------------------------------------------
app.listen(PORT, () => {
  console.log("[server] Attendance server listening on port " + PORT + " (mode: " + mode + ")");
  pollOnce();
});
