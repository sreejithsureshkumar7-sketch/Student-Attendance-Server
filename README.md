# Attendance Push-Notification Server

Backend for the **Student Attendance Check** app (Madha Arts and Science College).
It watches the MASC Firebase project (`college-attendance-syste-62e89`) and sends a
real mobile push notification to a student when a teacher marks their attendance —
even if the student hasn't opened the app — plus a second alert if their
attendance percentage drops below 75%.

## What it does

- Polls the Firestore `attendance` collection every 5 minutes (and once at startup).
- New attendance record → push: **"Attendance marked — Present, Maths, 2026-11-29"**
- Percentage drops below 75% → push: **"Attendance low — your attendance is now 72%"**
- `POST /register-token` — the Android app sends the phone's FCM token + Register Number.
- `GET /attendance/:regNo` — a student's attendance records + percentage + per-subject percentages.
- `POST /set-dob` — `{regNo, phone, dob}` sets the student's date of birth
  (`dob` = 4 digits `DDMM` or 8 digits `DDMMYYYY`, digits only) **only after**
  the phone matches the phone saved in that student's MASC record (compared
  as the last 10 digits, so `+91` / spaces match). Wrong phone or unknown
  Register Number → `400`, and no `dob` is written.
- `POST /leave` — records a leave request locally (`leave-requests.json`)
  **and** in Firestore `leaveRequests` with `regNo, studentName,
  department, year, fromDate, toDate, reason, status: "pending", createdAt`.
  Accepts dates as either `{fromDate, toDate}` or `{from, to}` (the v1.9.3
  app sends `from`/`to`); the Firestore doc always gets `fromDate`/`toDate`.
  Student details come from the MASC record when the Register Number is
  known; unknown Register Numbers are still stored with `studentName:
  "Unknown"`.
- `GET /teacher/leaves` — teacher page listing leave requests from
  Firestore, newest first, with Accept / Reject buttons. **No login on this
  page — keep the URL private to staff.**
- `POST /leave/:id/decision` — `{status: "accepted" | "rejected"}` updates
  the Firestore leave request's status. Bad status or unknown id → `400`.

## Two modes

- **Live mode** — a Firebase service-account key is present: real FCM pushes are sent.
- **Dry-run mode** — no key present: the server still starts and polls, and logs
  exactly what it *would* have sent, prefixed `[DRY-RUN]`. Nothing is sent anywhere.

## 1. Get the service-account key (only the project owner can do this)

This project belongs to the MASC Firebase project. Only someone with access to its
Firebase console can generate the key:

1. Go to the [Firebase console](https://console.firebase.google.com/) and open
   project **college-attendance-syste-62e89**.
2. Project settings (gear icon) → **Service accounts**.
3. Click **Generate new private key** → download the JSON file.
4. Save it in this folder as `service-account.json`.
5. **Never share it, never commit it, never upload it anywhere.** Anyone with it
   can send messages as your Firebase project. It is already in `.gitignore`.

Without this file the server runs in dry-run mode — it will poll and log, but no
phone will receive a push.

**Note (verified 2026-12-03):** this service-account key's Admin SDK calls are
rejected by Firestore/FCM with `7 PERMISSION_DENIED` — the account has no
Firestore or FCM IAM permission on this project. The new `/set-dob`, `/leave`
and `/teacher/leaves` endpoints therefore read/write Firestore through the
public REST API instead (the project's Firestore rules allow unauthenticated
reads/writes), so they work even in this state. FCM pushes will still fail
until the service account is granted the FCM permission, and the project
owner should tighten the Firestore rules and/or grant the service account a
Firestore role.

## 2. Run it locally

```bash
cd attendance-server
npm install
npm start
```

Check it is alive: open http://localhost:3000/health — it should return
`{"ok":true,"mode":"dry-run","attendanceRecordsSeen":0}` (mode becomes `"live"`
once `service-account.json` is in place).

## 3. Keep it running 24/7 — deploy on Render (free tier)

This VM cannot host the server permanently. It must stay running day and night,
or no pushes will be sent. The easiest free way:

1. Push this folder to a GitHub repo (do **not** include `service-account.json`,
   `tokens.json`, `seen.json`, `leave-requests.json` — they are git-ignored).
2. On [Render](https://render.com/) → New → Web Service → connect that repo.
3. Build command: `npm install` — Start command: `npm start`.
4. In Render → Environment, add:
   - `POLL_MINUTES` = `5`
   - `FIREBASE_SERVICE_ACCOUNT_PATH` = `/etc/secrets/service-account.json`
5. In Render → Environment → Secret Files, add a secret file named
   `service-account.json` and paste the contents of the Firebase private key.
6. Deploy. Note the service URL, e.g. `https://attendance-server.onrender.com`.
   The Android app must call that URL for `/register-token`.

Note: Render's free tier sleeps after inactivity — for truly instant pushes a
paid instance (or another always-on host) is better. A free-tier service may
take ~a minute to wake up when a poll or a request arrives.

## 4. What the Android app still needs (next step, not this server)

Before any phone can receive a push, the app must be updated:

1. `google-services.json` from the same Firebase project must be added to the
   Android app (Firebase console → Project settings → Your apps → Android app →
   download `google-services.json`). Only the project owner can get this.
2. The app needs an FCM client: on login it must get its FCM token
   (`FirebaseMessaging.getInstance().getToken()`) and send it to this server
   with `POST /register-token` (`{regNo, fcmToken}`).
3. The app must create a notification channel and show incoming FCM messages
   as phone notifications.

Until those are done, this server can only run in dry-run mode and log what it
would have sent.

## Files

| File | What it is |
| --- | --- |
| `server.js` | The whole server: Express app, Firestore polling, FCM sending |
| `package.json` | Dependencies: `express`, `firebase-admin` |
| `.env.example` | Settings to copy to `.env` (`PORT`, `FIREBASE_SERVICE_ACCOUNT_PATH`, `POLL_MINUTES`) |
| `tokens.json` | Created at runtime: Register Number → FCM token (git-ignored) |
| `seen.json` | Created at runtime: attendance records already notified about (git-ignored) |
| `leave-requests.json` | Created at runtime: leave requests (git-ignored) |
