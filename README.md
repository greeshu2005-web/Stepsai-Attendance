# Attendance Portal

A small full-stack web app where people mark each day as **Present**, **Work from home** or **On leave**, and admins see the whole team.

- **Backend:** Node.js (built-in `http`), Postgres on Supabase (via the `pg` package)
- **Frontend:** plain HTML, CSS and JavaScript (no build step), light and dark mode, mobile friendly
- **Dependencies:** just `pg`. Run `npm install` once.
- **Required setting:** `DATABASE_URL` = your Supabase connection string. Tables are in the `attendance_portal` schema (see `schema.sql`).

## Run it

Requires **Node.js 22.5 or newer**.

```bash
cd attendance-portal
npm start          # or: node server.js
```

Open http://localhost:3000 and create an account. **The first account you register becomes the admin.** Everyone after that is an employee, and admins can promote people from the Team tab.

The public domain is `https://stepsai.attendance.in`. To run it on that domain, point the DNS record for `stepsai.attendance.in` to the server and put the Node app behind an HTTPS reverse proxy. The app remains in this folder and keeps its existing `public/` and `data/` layout.

## Features

**Everyone**
- One-tap marking for any day, with an optional note
- Month calendar with colour-coded days; click any day to view or change it
- Monthly counts, including weekdays you haven't marked yet
- Rules: can't mark Present for a future date, can edit the last 31 days, can plan leave or WFH up to 120 days ahead

**Admins** (Team tab)
- Team board for any date, with an override dropdown to correct anyone's status
- Monthly summary per person, plus **Export CSV**
- Promote or demote people (the last admin can't be demoted)

## Configuration (environment variables)

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `HOST` | `0.0.0.0` | Interface to bind |
| `APP_TIMEZONE` | `Asia/Kolkata` | Decides what "today" means |
| `ALLOW_REGISTRATION` | `true` | Set to `false` after your team has signed up to close public sign-up |
| `DATA_DIR` | `./data` | Where the SQLite database lives |
| `COOKIE_SECURE` | auto | Set `true` when serving over HTTPS (also auto-detected via `X-Forwarded-Proto`) |
| `PUBLIC_URL` | `https://stepsai.attendance.in` | Public canonical address shown by the server |

## Project layout

```
server.js        HTTP server, routing, auth, API
db.js            SQLite schema
public/          index.html, styles.css, app.js, favicon.svg
data/            created on first run (database file; back this up)
```

## API summary

All routes are JSON under `/api`.

| Method | Path | Who |
|---|---|---|
| POST | `/register`, `/login`, `/logout` | public |
| GET | `/config`, `/me` | public / signed in |
| GET | `/attendance?month=YYYY-MM` | signed in |
| PUT | `/attendance` `{date, status, note}` | signed in |
| DELETE | `/attendance/:date` | signed in |
| GET | `/admin/day?date=`, `/admin/month?month=`, `/admin/export?month=`, `/admin/users` | admin |
| PUT | `/admin/attendance` `{user_id, date, status, note}` | admin |
| DELETE | `/admin/attendance/:userId/:date` | admin |
| POST | `/admin/users/:id/role` `{role}` | admin |

`status` is one of `present`, `wfh`, `leave`.

## Security notes

- Passwords are hashed with scrypt and a per-user salt; sessions are random tokens stored hashed, in an HttpOnly, SameSite=Lax cookie.
- Failed logins are rate limited per IP and email.
- Mutating requests must be same-origin JSON; a strict Content-Security-Policy is set.
- The UI builds the page with text nodes only (notes can't inject HTML), and CSV export neutralises spreadsheet formulas.
- For real deployment, put it behind HTTPS (e.g. a reverse proxy such as Caddy or nginx).

## Ideas for next steps

Email notifications, holiday calendar, leave balances and approval workflow, team or department grouping, password reset by email.
